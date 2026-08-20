// R17-D. OPTIMISTIC STATE COMMIT (TOB-MSIG-4 class): state written before the
// confirming message is known to have landed.
//
// The registrar sends every cross-contract message NON-BOUNCEABLE (measured in
// R17-A), and its own bounce handler is a no-op, so "the confirming message
// failed" is a fact the registrar can never observe. The question this file
// answers is: for each such commit, WHAT IS THE STATE if the message dies, and
// WHO can repair it.
//
// The reachable, non-hypothetical trigger used throughout is a MINTER ROTATION:
// `SetMinter` on the collection is a documented v5-migration lever (and applies
// IMMEDIATELY until LockHandover is pulled), while the registrar's
// `cfg.nftCollection` is frozen forever once totalNames > 0 (V7-18b). The two
// pointers are independent and nothing cross-checks them.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, contractAddress, toNano } from '@ton/core';
import {
    deployStack, GRAM, YEAR, GRACE, legacyFees, Labels, printSends, sendsOf, internal,
    phases, num, bal, stateHash, accType, register, wire, itemAddress, ITEM_CODE,
    itemData, itemTerm, itemNonce, regOwner, exitOrRefusal, registerOps, attest, sigUntil,
    ATT_PURPOSE, regNameHash, uriSuffixCell,
    commitBody, commitmentHash, revealBody, adoptItemBody, pushTermBody, renewV2Body,
    makePermanentBody, ADOPT_ITEM_MIN_VALUE, PUSH_TERM_MIN_VALUE, startAuctionBody,
    placeBidBody, settleAuctionBody, transferBody, resyncOwnerBody, setMinterBody,
} from './_r17';
import { mintBody } from '../../../wrappers/EmojiNft';

const NAME = '\u{1F680}\u{1F319}';
const NAME3 = '\u{1F680}\u{1F319}\u{1F41B}';

describe('R17-D — optimistic commit', () => {
    it('D1 — a rotated minter turns every registration into a full-price no-NFT sale', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        const other = await s.bc.treasury('other');
        await wire(s);
        const L = new Labels().add(s.registrar, 'REGISTRAR').add(s.collection, 'COLLECTION')
            .add(buyer.address, 'buyer').add(other.address, 'newminter');

        // v5-migration lever: point the collection at a different minter.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(other.address) });

        const spendBefore = await bal(s.bc, buyer.address);
        const colBefore = await bal(s.bc, s.collection);
        const { h, r } = await register(s, NAME, 2, buyer);
        const it = itemAddress(ITEM_CODE(), h, s.collection);
        L.add(it, 'item');
        printSends('Reveal with the minter rotated away', r, L);

        const colTx = r.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === s.collection.hash.toString('hex'));
        console.log(`  registrar exit: ${exitOrRefusal(r, s.registrar)}   ` +
            `collection exit: ${(colTx?.description as any)?.computePhase?.exitCode} (402 = ERR_NOT_MINTER)`);
        console.log(`  registry says owner = ${(await regOwner(s.bc, s.registrar, h)).toString().slice(0, 12)}… ` +
            `(buyer = ${buyer.address.toString().slice(0, 12)}…)`);
        console.log(`  registry isRegistered = ${await num(s.bc, s.registrar, 'isRegistered', [h])}, ` +
            `totalNames = ${await num(s.bc, s.registrar, 'totalNames')}, ` +
            `syncNonce = ${await num(s.bc, s.registrar, 'syncNonceOf', [h])}`);
        console.log(`  ITEM ACCOUNT STATE: ${await accType(s.bc, it)}   (balance ${Number(await bal(s.bc, it)) / 1e9})`);
        console.log(`  buyer spent ${(Number(spendBefore - (await bal(s.bc, buyer.address))) / 1e9).toFixed(9)} GRAM`);
        console.log(`  MINT_VALUE fate: collection balance ${Number(colBefore) / 1e9} -> ` +
            `${Number(await bal(s.bc, s.collection)) / 1e9} (it KEPT the 0.08 and threw)`);

        expect(exitOrRefusal(r, s.registrar)).toBe(0);              // buyer sees success
        expect((colTx?.description as any)?.computePhase?.exitCode).toBe(402);
        expect(await num(s.bc, s.registrar, 'isRegistered', [h])).toBe(-1n);
        expect(await accType(s.bc, it)).not.toBe('active');          // no NFT exists

        // ---- can ANY registrar-side op repair it?
        const ad = await other.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.1'),
            body: adoptItemBody(h) });
        printSends('AdoptItem attempt', ad, L);
        const adCol = ad.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === s.collection.hash.toString('hex'));
        console.log(`  AdoptItem: registrar exit ${exitOrRefusal(ad, s.registrar)}, ` +
            `collection exit ${(adCol?.description as any)?.computePhase?.exitCode} -> item still ${await accType(s.bc, it)}`);
        expect((adCol?.description as any)?.computePhase?.exitCode).toBe(402);

        const pt = await other.send({ to: s.registrar, value: PUSH_TERM_MIN_VALUE + GRAM('0.1'),
            body: pushTermBody(h) });
        const ptCol = pt.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === s.collection.hash.toString('hex'));
        console.log(`  PushTerm: registrar exit ${exitOrRefusal(pt, s.registrar)}, ` +
            `collection exit ${(ptCol?.description as any)?.computePhase?.exitCode}`);
        expect((ptCol?.description as any)?.computePhase?.exitCode).toBe(402);

        // ---- the only door left is the COLLECTION ADMIN
        const am = await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash: h, owner: buyer.address, expiresAt: s.bc.now! + YEAR,
                emojiCount: 2, syncNonce: 1, individualContent: beginCell().endCell() }) });
        console.log(`  collection-admin Mint: item now ${await accType(s.bc, it)}, ` +
            `owner=${(await itemData(s.bc, it)).owner?.toString().slice(0, 12)}…, ` +
            `item nonce=${await itemNonce(s.bc, it)} (registry nonce=${await num(s.bc, s.registrar, 'syncNonceOf', [h])})`);
        expect(await accType(s.bc, it)).toBe('active');
        expect(await itemNonce(s.bc, it)).toBe(0);   // R13X-2 sentinel: relays permanently dropped
        // the item exists but its relays are dead until AdoptItem — which still
        // cannot run, because AdoptItem also goes through the rotated minter.
        const ad2 = await other.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.1'),
            body: adoptItemBody(h) });
        const ad2Col = ad2.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === s.collection.hash.toString('hex'));
        console.log(`  AdoptItem after admin Mint: collection exit ${(ad2Col?.description as any)?.computePhase?.exitCode}, ` +
            `item nonce still ${await itemNonce(s.bc, it)}`);
        expect(await itemNonce(s.bc, it)).toBe(0);
    });

    it('D2 — a renewal the item never hears extends the registry and strands the NFT', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        const other = await s.bc.treasury('other');
        const buyer2 = await s.bc.treasury('buyer2');
        await wire(s);
        const { h } = await register(s, NAME, 2, buyer);
        const it = itemAddress(ITEM_CODE(), h, s.collection);
        const L = new Labels().add(s.registrar, 'REGISTRAR').add(s.collection, 'COLLECTION')
            .add(it, 'item').add(buyer.address, 'buyer').add(other.address, 'newminter');
        console.log(`  minted OK: item expiresAt=${(await itemTerm(s.bc, it)).expiresAt}, ` +
            `registry expiry=${await num(s.bc, s.registrar, 'expiryOf', [h])}`);

        // rotate, then renew for 5 more years
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(other.address) });
        const price = await num(s.bc, s.registrar, 'priceRenew', [2n, 5n]);
        const rn = await buyer.send({ to: s.registrar, value: price + GRAM('0.5'),
            body: renewV2Body({ nameHash: h, numYears: 5 }) });
        printSends('RenewName with the minter rotated', rn, L);
        console.log(`  paid ${Number(price) / 1e9} GRAM; registrar exit ${exitOrRefusal(rn, s.registrar)}`);
        console.log(`  registry expiry=${await num(s.bc, s.registrar, 'expiryOf', [h])}  ` +
            `item expiresAt=${(await itemTerm(s.bc, it)).expiresAt}  DIVERGED=` +
            `${(await num(s.bc, s.registrar, 'expiryOf', [h])) !== BigInt((await itemTerm(s.bc, it)).expiresAt)}`);
        expect(exitOrRefusal(rn, s.registrar)).toBe(0);
        expect(await num(s.bc, s.registrar, 'expiryOf', [h]))
            .not.toBe(BigInt((await itemTerm(s.bc, it)).expiresAt));

        // walk past the ITEM's (unextended) term + grace and try to sell
        s.bc.now! += YEAR + GRACE + 10;
        const sell = await buyer.send({ to: it, value: GRAM('1'),
            body: transferBody({ newOwner: buyer2.address, responseDestination: null,
                forwardTonAmount: 0n, forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
        const sellExit = (sell.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === it.hash.toString('hex'))
            ?.description as any)?.computePhase?.exitCode;
        console.log(`  4 years of paid term left in the registry; the NFT refuses to transfer: exit ${sellExit} (410 = ERR_EXPIRED)`);
        console.log(`  registry still says the name is live: inGracePeriod=${await num(s.bc, s.registrar, 'inGracePeriod', [h])}, ` +
            `expiry=${await num(s.bc, s.registrar, 'expiryOf', [h])} vs now=${s.bc.now}`);
        expect(sellExit).toBe(410);
        expect((await itemData(s.bc, it)).owner!.toString()).toBe(buyer.address.toString());

        // the heal, once the pointers agree again
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(s.registrar) });
        const heal = await s.bc.treasury('healer').then(hw => hw.send({ to: s.registrar,
            value: PUSH_TERM_MIN_VALUE + GRAM('0.1'), body: pushTermBody(h) }));
        console.log(`  after SetMinter(registrar) + permissionless PushTerm: item expiresAt=` +
            `${(await itemTerm(s.bc, it)).expiresAt} (registry ${await num(s.bc, s.registrar, 'expiryOf', [h])})`);
        const sell2 = await buyer.send({ to: it, value: GRAM('1'),
            body: transferBody({ newOwner: buyer2.address, responseDestination: null,
                forwardTonAmount: 0n, forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
        const e2 = (sell2.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === it.hash.toString('hex'))
            ?.description as any)?.computePhase?.exitCode;
        console.log(`  the NFT transfers again: exit ${e2}`);
        expect(await num(s.bc, s.registrar, 'expiryOf', [h]))
            .toBe(BigInt((await itemTerm(s.bc, it)).expiresAt));
        expect(e2).toBe(0);
    });

    it('D3 — SettleAuction deletes the lot and books the hammer before the mint lands', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const bidder = await s.bc.treasury('bidder');
        const other = await s.bc.treasury('other');
        const stranger = await s.bc.treasury('stranger');
        await wire(s);
        const L = new Labels().add(s.registrar, 'REGISTRAR').add(s.collection, 'COLLECTION')
            .add(bidder.address, 'bidder').add(other.address, 'newminter');

        const h = regNameHash(NAME3), c = uriSuffixCell(NAME3);
        await s.admin.send({ to: s.registrar, value: GRAM('0.5'),
            body: startAuctionBody({ nameHash: h, name: NAME3, emojiCount: 3, numYears: 1,
                startBid: toNano('150'), duration: 86400, content: c,
                signature: attest(h, 3, c, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n,
                    ATT_PURPOSE.startAuction), sigValidUntil: sigUntil(s.bc) }) });
        await bidder.send({ to: s.registrar, value: toNano('150'), body: placeBidBody(h) });
        // rotate AFTER the bid is escrowed
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(other.address) });
        s.bc.now! += 90000;

        const escBefore = await num(s.bc, s.registrar, 'totalEscrowedBids');
        const freeBefore = await num(s.bc, s.registrar, 'freeBalance');
        const res = await stranger.send({ to: s.registrar, value: GRAM('0.1'), body: settleAuctionBody(h) });
        printSends('SettleAuction with the minter rotated', res, L);
        const it = itemAddress(ITEM_CODE(), h, s.collection);
        console.log(`  settle exit ${exitOrRefusal(res, s.registrar)}; lot gone = ${(await num(s.bc, s.registrar, 'hasAuction', [h])) === 0n}`);
        console.log(`  escrow ${Number(escBefore) / 1e9} -> ${Number(await num(s.bc, s.registrar, 'totalEscrowedBids')) / 1e9}, ` +
            `freeBalance ${Number(freeBefore) / 1e9} -> ${Number(await num(s.bc, s.registrar, 'freeBalance')) / 1e9}`);
        console.log(`  registry owner = ${(await regOwner(s.bc, s.registrar, h)).toString().slice(0, 12)}… (winner)`);
        console.log(`  ITEM: ${await accType(s.bc, it)}  — the winner paid 150 GRAM and holds no NFT`);
        expect(await accType(s.bc, it)).not.toBe('active');
        expect(await num(s.bc, s.registrar, 'hasAuction', [h])).toBe(0n);
        expect((await regOwner(s.bc, s.registrar, h)).toString()).toBe(bidder.address.toString());
    });

    it('D4 — UpdateExpiryReq carries no StateInit: the term push to a never-minted item parks value at a dead address', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        const stranger = await s.bc.treasury('stranger');
        // register BEFORE wiring the collection — V7-18b keeps this ordering legal
        const { h } = await register(s, NAME, 2, buyer);
        await wire(s);
        const it = itemAddress(ITEM_CODE(), h, s.collection);
        const L = new Labels().add(s.registrar, 'REGISTRAR').add(s.collection, 'COLLECTION').add(it, 'item(none)');
        console.log(`  registered with no collection wired: item account = ${await accType(s.bc, it)}`);

        const res = await stranger.send({ to: s.registrar, value: PUSH_TERM_MIN_VALUE + GRAM('0.1'),
            body: pushTermBody(h) });
        printSends('PushTerm to a never-minted item', res, L);
        console.log(`  item account after: ${await accType(s.bc, it)}, balance ${Number(await bal(s.bc, it)) / 1e9} GRAM`);
        console.log(`  (Mint carries StateInit; UpdateExpiryReq does NOT — measured in R17-A: ` +
            `REGISTRAR->COLLECTION 0x1f04537a init=YES vs 0x3c81aa02 init=no)`);
        expect(await accType(s.bc, it)).not.toBe('active');
        expect(await bal(s.bc, it)).toBeGreaterThan(0n);   // value came to rest at a dead address

        // and AdoptItem cannot fix it either: adopt requires owner != null
        const ad = await stranger.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.1'),
            body: adoptItemBody(h) });
        printSends('AdoptItem on a never-minted item', ad, L);
        const itTx = ad.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === it.hash.toString('hex'));
        console.log(`  AdoptItem -> item exit ${(itTx?.description as any)?.computePhase?.exitCode} (405 = ERR_NOT_INIT); ` +
            `item account ${await accType(s.bc, it)}, balance ${Number(await bal(s.bc, it)) / 1e9}`);
        console.log(`  NOTE: the StateInit on the Mint DID deploy the shell (code installed, ` +
            `owner=${(await itemData(s.bc, it)).owner}) even though compute threw — the parked ` +
            `value is therefore reclaimable by a later successful Mint, not burnt.`);
        expect((itTx?.description as any)?.computePhase?.exitCode).toBe(405);
        expect((await itemData(s.bc, it)).owner).toBeNull();
    });

    it('D5 — the repair window: a transfer of a nonce-0 item is dropped, then REVERSED by anyone', async () => {
        // Reproduces the full "mint never landed" repair sequence in the natural
        // order and measures what happens if a marketplace sale lands inside it.
        const s = await deployStack();
        legacyFees(s.bc);
        const seller = await s.bc.treasury('seller');
        const buyer = await s.bc.treasury('buyer');
        const stranger = await s.bc.treasury('stranger');
        const parked = await s.bc.treasury('parked');
        await wire(s);
        const L = new Labels().add(s.registrar, 'REGISTRAR').add(s.collection, 'COLLECTION')
            .add(seller.address, 'seller').add(buyer.address, 'buyer');

        // 1. minter rotated away -> the sale's mint dies (D1)
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(parked.address) });
        const { h } = await register(s, NAME, 2, seller);
        const it = itemAddress(ITEM_CODE(), h, s.collection);
        L.add(it, 'item');
        // 2. minter rotated back (migration finished / rolled back)
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(s.registrar) });
        // 3. collection admin repairs the missing item — the ONLY door (D1)
        await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash: h, owner: seller.address, expiresAt: s.bc.now! + YEAR,
                emojiCount: 2, syncNonce: 7, individualContent: beginCell().endCell() }) });
        console.log(`  after admin repair: item nonce=${await itemNonce(s.bc, it)} (R13X-2 stamps 0), ` +
            `registry nonce=${await num(s.bc, s.registrar, 'syncNonceOf', [h])}`);
        expect(await itemNonce(s.bc, it)).toBe(0);

        // 4. a marketplace sale lands BEFORE anyone fires AdoptItem
        const regBefore = await bal(s.bc, s.registrar);
        const res = await seller.send({ to: it, value: GRAM('1'),
            body: transferBody({ newOwner: buyer.address, responseDestination: null,
                forwardTonAmount: 0n, forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
        printSends('sale of a nonce-0 item', res, L);
        const regTx = res.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === s.registrar.hash.toString('hex'));
        console.log(`  registrar exit ${(regTx?.description as any)?.computePhase?.exitCode} (ACCEPTED, no bounce), ` +
            `out messages ${regTx?.outMessages.size}`);
        console.log(`  item owner   = ${(await itemData(s.bc, it)).owner!.toString().slice(0, 12)}… (buyer)`);
        console.log(`  registry owner = ${(await regOwner(s.bc, s.registrar, h)).toString().slice(0, 12)}… (STILL the seller)`);
        console.log(`  registrar balance ${Number(regBefore) / 1e9} -> ${Number(await bal(s.bc, s.registrar)) / 1e9} ` +
            `(kept the relay's value, wrote nothing, told nobody)`);
        expect((await regOwner(s.bc, s.registrar, h)).toString()).toBe(seller.address.toString());
        expect((await itemData(s.bc, it)).owner!.toString()).toBe(buyer.address.toString());
        expect(await bal(s.bc, s.registrar)).toBeGreaterThan(regBefore);

        // 5. ANY stranger now fires the permissionless repair and the sale is undone
        const ad = await stranger.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.1'),
            body: adoptItemBody(h) });
        printSends('permissionless AdoptItem after the sale', ad, L);
        const nowOwner = (await itemData(s.bc, it)).owner!.toString();
        console.log(`  NFT owner after AdoptItem: ${nowOwner.slice(0, 12)}…  ` +
            `seller=${seller.address.toString().slice(0, 12)}…  buyer=${buyer.address.toString().slice(0, 12)}…`);
        console.log(`  => the completed sale was REVERSED by a 0.25 GRAM permissionless message`);
        expect(nowOwner).toBe(seller.address.toString());
        expect(await itemNonce(s.bc, it)).toBe(1);
        // and it is one-shot: a second adopt is refused
        const ad2 = await stranger.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.1'),
            body: adoptItemBody(h) });
        const it2 = ad2.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === it.hash.toString('hex'));
        console.log(`  second AdoptItem: item exit ${(it2?.description as any)?.computePhase?.exitCode} (421 = ERR_ALREADY_IN_SYNC)`);
        expect((it2?.description as any)?.computePhase?.exitCode).toBe(421);
    });

    it('D7 — the same window with NO minter rotation: register-before-wire (V7-18b) + admin repair', async () => {
        // Removes the only "admin did something unusual" ingredient from D5.
        // V7-18b deliberately allows SetNftCollection AFTER the first sale
        // ("a deploy-ordering slip must not be permanent"), which is precisely
        // how a live registry record with no item arises on launch day.
        const s = await deployStack();
        legacyFees(s.bc);
        const seller = await s.bc.treasury('seller');
        const buyer = await s.bc.treasury('buyer');
        const stranger = await s.bc.treasury('stranger');
        const { h } = await register(s, NAME, 2, seller);     // no collection wired yet
        await wire(s);                                        // ops notices and wires it
        const it = itemAddress(ITEM_CODE(), h, s.collection);
        const L = new Labels().add(s.registrar, 'REGISTRAR').add(s.collection, 'COLLECTION').add(it, 'item');
        console.log(`  registered before wiring: item ${await accType(s.bc, it)}, registry nonce=` +
            `${await num(s.bc, s.registrar, 'syncNonceOf', [h])}`);
        // the only door (D6): collection-admin Mint
        await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash: h, owner: seller.address, expiresAt: s.bc.now! + YEAR,
                emojiCount: 2, syncNonce: 1, individualContent: beginCell().endCell() }) });
        console.log(`  admin repair Mint -> item nonce=${await itemNonce(s.bc, it)}, registry nonce=` +
            `${await num(s.bc, s.registrar, 'syncNonceOf', [h])}`);
        expect(await itemNonce(s.bc, it)).toBe(0);
        // seller sells, then reverses it himself for 0.25 GRAM
        await seller.send({ to: it, value: GRAM('1'),
            body: transferBody({ newOwner: buyer.address, responseDestination: null,
                forwardTonAmount: 0n, forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
        expect((await itemData(s.bc, it)).owner!.toString()).toBe(buyer.address.toString());
        await seller.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.1'),
            body: adoptItemBody(h) });
        console.log(`  after the seller's own AdoptItem: NFT owner = ` +
            `${(await itemData(s.bc, it)).owner!.toString().slice(0, 12)}… (seller=` +
            `${seller.address.toString().slice(0, 12)}…, buyer=${buyer.address.toString().slice(0, 12)}…)`);
        expect((await itemData(s.bc, it)).owner!.toString()).toBe(seller.address.toString());
    });

    it('D6 — RE-VERIFY: the cited heal (SetMinter back + ResyncOwner) does not reach the never-minted cohort', async () => {
        // AUDIT_R15_ADVERSARIAL.md refutes "registrar/item diverge permanently
        // after a SetMinter rotation; neither repair reaches it" with:
        //   "Measured heal: SetMinter(registrar) then permissionless ResyncOwner
        //    -> fully healed."
        // That is true when the ITEM EXISTS. It is not the state V7 O-1 describes
        // — a name SOLD DURING the rotation has no item at all, and ResyncOwner
        // is a message TO the item.
        const s = await deployStack();
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        const parked = await s.bc.treasury('parked');
        const stranger = await s.bc.treasury('stranger');
        await wire(s);
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(parked.address) });
        const { h } = await register(s, NAME, 2, buyer);
        const it = itemAddress(ITEM_CODE(), h, s.collection);
        const L = new Labels().add(s.registrar, 'REGISTRAR').add(s.collection, 'COLLECTION').add(it, 'item(none)');

        // the cited heal, step 1
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(s.registrar) });
        // the cited heal, step 2
        const rs = await stranger.send({ to: it, value: GRAM('0.5'), body: resyncOwnerBody() });
        printSends('ResyncOwner on a name whose item was never minted', rs, L);
        const itTx = rs.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === it.hash.toString('hex'));
        console.log(`  item account = ${await accType(s.bc, it)}; tx at the item address: ` +
            `${itTx ? `exit ${(itTx.description as any)?.computePhase?.exitCode ?? '(no compute — uninit account)'}` : 'none'}`);
        const rsBack = sendsOf(rs, L).find(x => x.op === '0xffffffff');
        console.log(`  TON auto-bounced the healer's own bounceable message: ${!!rsBack} ` +
            `(${rsBack ? Number(rsBack.value) / 1e9 : 0} GRAM back) — the item address holds ` +
            `${Number(await bal(s.bc, it)) / 1e9} GRAM`);
        console.log(`  registry owner still ${(await regOwner(s.bc, s.registrar, h)).toString().slice(0, 12)}…, NFT still does not exist`);
        expect(await accType(s.bc, it)).not.toBe('active');
        expect(rsBack, 'the heal message bounces off a non-existent item').toBeTruthy();

        // AdoptItem now that the minter is back: reaches the item, deploys the
        // shell, and still refuses (405) because the shell has no owner.
        const ad = await stranger.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.1'),
            body: adoptItemBody(h) });
        const adIt = ad.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === it.hash.toString('hex'));
        console.log(`  AdoptItem with the minter restored -> item exit ` +
            `${(adIt?.description as any)?.computePhase?.exitCode} (405 = ERR_NOT_INIT), ` +
            `owner=${(await itemData(s.bc, it)).owner}`);
        expect((adIt?.description as any)?.computePhase?.exitCode).toBe(405);
        expect((await itemData(s.bc, it)).owner).toBeNull();

        // the ONLY door: the collection admin
        await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash: h, owner: buyer.address, expiresAt: s.bc.now! + YEAR,
                emojiCount: 2, syncNonce: 1, individualContent: beginCell().endCell() }) });
        const ad2 = await stranger.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.1'),
            body: adoptItemBody(h) });
        console.log(`  after collection-admin Mint + AdoptItem: item nonce=${await itemNonce(s.bc, it)}, ` +
            `registry nonce=${await num(s.bc, s.registrar, 'syncNonceOf', [h])}, ` +
            `owner=${(await itemData(s.bc, it)).owner?.toString().slice(0, 12)}…`);
        expect(await itemNonce(s.bc, it)).toBe(Number(await num(s.bc, s.registrar, 'syncNonceOf', [h])));
    });
});
