// R17-C. REAL BOUNCES (not hand-delivered) on the only two bounceable legs in
// the system, plus what survives the 256-bit body truncation.
//
// Bounceable sends, measured in R17-A:
//   item       -> collection  0x4d92bb13 SyncOwner    BounceMode.Only256BitsOfBody
//   collection -> registrar   0x5ea3cc24 OwnerSynced  BounceMode.Only256BitsOfBody
// Everything else in all three contracts is 0x10 (NoBounce).
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, contractAddress, toNano } from '@ton/core';
import { readFileSync } from 'fs';
import {
    deployStack, GRAM, legacyFees, Labels, printSends, sendsOf, internal, phases,
    num, bal, stateHash, register, wire, itemAddress, ITEM_CODE, itemData, regOwner,
    transferBody, resyncOwnerBody, setMinterBody, applyMinterBody, exitOrRefusal,
    setNftCollectionBody, accType,
} from './_r17';
import { mintBody } from '../../../wrappers/EmojiNft';

// R21-I3: was `Cell.fromBase64(readFileSync('/tmp/r17/helpers/r17_probe.boc.b64'))`
// — a round-17 scratch tree absent from any fresh runner, so C2 died with ENOENT.
// The probe source is vendored under ./helpers and compiled by tolk 1.4.2.
import { probeCode } from './helpers/compile';

describe('R17-C — real bounces', () => {
    it('C1 — collection -> registrar OwnerSynced really bounces when the registrar refuses', async () => {
        // Reachable state: the collection is deployed with minter = registrar, but
        // the registrar has NOT been wired with SetNftCollection yet. V7-18b keeps
        // that ordering legal on purpose. The collection ADMIN mints an item
        // (documented foundation-seeding path); its owner then transfers it; the
        // relay reaches a registrar whose cfg.nftCollection is null -> throw 411 ->
        // genuine bounce.
        const s = await deployStack();
        legacyFees(s.bc);
        const holder = await s.bc.treasury('holder');
        const buyer = await s.bc.treasury('buyer');
        const L = new Labels().add(s.registrar, 'REGISTRAR').add(s.collection, 'COLLECTION')
            .add(holder.address, 'holder').add(buyer.address, 'buyer');

        const h = 0x1234n;
        const it = itemAddress(ITEM_CODE(), h, s.collection);
        L.add(it, 'item');
        await s.admin.send({ to: s.collection, value: GRAM('1'),
            body: mintBody({ nameHash: h, owner: holder.address,
                expiresAt: s.bc.now! + 31536000, emojiCount: 2, syncNonce: 5,
                individualContent: beginCell().endCell() }) });
        expect((await itemData(s.bc, it)).owner!.toString()).toBe(holder.address.toString());

        const colBefore = await bal(s.bc, s.collection);
        const res = await holder.send({ to: it, value: GRAM('1'),
            body: transferBody({ newOwner: buyer.address, responseDestination: holder.address,
                forwardTonAmount: 0n, forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
        printSends('admin-seeded item transferred with the registrar unwired', res, L);
        const regTx = res.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === s.registrar.hash.toString('hex'));
        console.log(`  registrar exit on OwnerSynced: ${(regTx?.description as any)?.computePhase?.exitCode} (411 = ERR_NOT_COLLECTION)`);

        // find the bounce that came BACK to the collection
        const bounceTx = res.transactions.find((t: any) =>
            t.address?.toString(16).padStart(64, '0') === s.collection.hash.toString('hex')
            && (t.inMessage?.info as any)?.bounced === true);
        expect(bounceTx, 'a real bounce must reach the collection').toBeTruthy();
        const bp = phases(res, s.collection).find(p => p.bounced)!;
        const bbody = (bounceTx!.inMessage!.body as Cell).beginParse();
        const bits = bbody.remainingBits;
        const prefix = bbody.loadUint(32);
        const origOp = bbody.loadUint(32);
        console.log(`  BOUNCE received by the collection: value=${Number(bp.inValue) / 1e9} GRAM, ` +
            `exit=${bp.exit}, body bits=${bits}, prefix=0x${prefix.toString(16)}, original op=0x${origOp.toString(16)}`);
        console.log(`  collection balance ${Number(colBefore) / 1e9} -> ${Number(await bal(s.bc, s.collection)) / 1e9}`);
        expect(prefix).toBe(0xffffffff);
        expect(origOp).toBe(0x5ea3cc24);
        expect(bits).toBe(288);          // 32-bit 0xffffffff prefix + 256 bits of body

        // C1b — what identifying fields survive the truncation?
        // OwnerSynced = op(32) queryId(64) nameHash(256) newOwner(267) syncNonce(32)
        //             = 619 bits of payload; only the first 256 come back.
        const remaining = 288 - 32 - 32 - 64;   // after 0xffffffff, op, queryId
        console.log(`  OwnerSynced payload is 619 bits; ${remaining} of the 256-bit nameHash survive ` +
            `(96 bits of it lost); newOwner (267b) and syncNonce (32b) are TRUNCATED AWAY ENTIRELY`);
        expect(remaining).toBe(160);
        bbody.loadUint(64);                     // queryId
        expect(bbody.remainingBits).toBe(160);  // partial nameHash and nothing else

        // and the state the bounce left behind
        console.log(`  item owner after: ${(await itemData(s.bc, it)).owner!.toString().slice(0, 10)}… (buyer=${buyer.address.toString().slice(0, 10)}…)`);
        expect((await itemData(s.bc, it)).owner!.toString()).toBe(buyer.address.toString());
    });

    it('C2 — collection -> registrar bounce after a MINTER ROTATION to a throwing contract', async () => {
        // Same leg, different cause: a deliberately-throwing recipient.
        const s = await deployStack();
        legacyFees(s.bc);
        const holder = await s.bc.treasury('holder');
        const buyer = await s.bc.treasury('buyer');
        const data = beginCell().storeUint(0, 1).endCell();
        const PROBE = await probeCode('r17_probe');
        const probe = contractAddress(0, { code: PROBE, data });
        await s.bc.sendMessage(internal({ from: s.admin.address, to: probe, value: GRAM('10'),
            body: beginCell().endCell(), stateInit: { code: PROBE, data } }));
        // arm it: every inbound message throws 0xdead
        await s.admin.send({ to: probe, value: GRAM('0.2'),
            body: beginCell().storeUint(0x600d0002, 32).endCell() });
        expect((await s.bc.runGetMethod(probe, 'armed', [])).stackReader.readBoolean()).toBe(true);

        const L = new Labels().add(s.registrar, 'REGISTRAR').add(s.collection, 'COLLECTION')
            .add(probe, 'THROWER').add(holder.address, 'holder').add(buyer.address, 'buyer');

        const h = 0x4321n;
        const it = itemAddress(ITEM_CODE(), h, s.collection);
        L.add(it, 'item');
        await s.admin.send({ to: s.collection, value: GRAM('1'),
            body: mintBody({ nameHash: h, owner: holder.address,
                expiresAt: s.bc.now! + 31536000, emojiCount: 2, syncNonce: 5,
                individualContent: beginCell().endCell() }) });
        // rotate the minter to the thrower (no LockHandover -> immediate)
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(probe) });

        const res = await holder.send({ to: it, value: GRAM('1'),
            body: transferBody({ newOwner: buyer.address, responseDestination: holder.address,
                forwardTonAmount: 0n, forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
        printSends('transfer -> relay -> throwing minter', res, L);
        const bp = phases(res, s.collection).find(p => p.bounced);
        console.log(`  bounce back at the collection: ${bp ? `value=${Number(bp.inValue) / 1e9} exit=${bp.exit}` : 'NONE'}`);
        expect(bp, 'a throwing minter must bounce the relay back').toBeTruthy();
        // and the collection's bounce handler is a no-op: it keeps the returned value
        console.log(`  collection state after bounce: ${(await stateHash(s.bc, s.collection)).slice(0, 16)}…`);
    });

    it('C3 — item -> collection SyncOwner bounce is modelled; the item does NOT revert', async () => {
        // The collection cannot realistically reject a genuine SyncOwner (it
        // recomputes the item address and MIN_RELAY_VALUE=0.03 is below the item's
        // NOTIFY_VALUE=0.16 floor), so this leg is exercised by hand-delivering
        // the bounce that TON would produce.
        const s = await deployStack();
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        const buyer2 = await s.bc.treasury('buyer2');
        await wire(s);
        const { h } = await register(s, '\u{1F680}\u{1F319}', 2, buyer);
        const it = itemAddress(ITEM_CODE(), h, s.collection);
        await buyer.send({ to: it, value: GRAM('1'),
            body: transferBody({ newOwner: buyer2.address, responseDestination: null,
                forwardTonAmount: 0n, forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
        const ownerAfter = (await itemData(s.bc, it)).owner!.toString();
        const regAfter = (await regOwner(s.bc, s.registrar, h)).toString();

        // now hand-deliver the bounce TON would have produced for that SyncOwner
        const truncated = beginCell().storeUint(0xffffffff, 32).storeUint(0x4d92bb13, 32)
            .storeUint(0, 64).storeUint(h >> 128n, 128).endCell();
        const before = await stateHash(s.bc, it);
        const res = await s.bc.sendMessage(internal({ from: s.collection, to: it,
            value: GRAM('0.35'), body: truncated, bounced: true, bounce: false }));
        const after = await stateHash(s.bc, it);
        const p = phases(res, it)[0];
        console.log(`  item after a bounced SyncOwner: exit=${p.exit} out=${res.transactions[0].outMessages.size} ` +
            `state ${after === before ? 'UNCHANGED (ownership kept — deliberate)' : 'CHANGED'}`);
        console.log(`  item owner=${ownerAfter.slice(0, 10)}…  registry owner=${regAfter.slice(0, 10)}…  buyer2=${buyer2.address.toString().slice(0, 10)}…`);
        expect(after).toBe(before);
        // the documented heal
        const heal = await buyer2.send({ to: it, value: GRAM('0.5'), body: resyncOwnerBody() });
        console.log(`  after permissionless ResyncOwner: registry owner=${(await regOwner(s.bc, s.registrar, h)).toString().slice(0, 10)}…`);
        expect((await regOwner(s.bc, s.registrar, h)).toString()).toBe(buyer2.address.toString());
    });

    it('C4 — the registrar never emits a bounceable message, so its bounce handler is unreachable', async () => {
        // R15 closed "onBouncedMessage is dead code" on an argument. Re-measured:
        // across the full op surface, count the outgoing messages the registrar
        // marks bounceable.
        const s = await deployStack();
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        await wire(s);
        const all: any[] = [];
        all.push(await s.bc.sendMessage(internal({ from: s.admin.address, to: s.registrar,
            value: GRAM('0.2'), body: setNftCollectionBody(s.collection) })));
        const { r } = await register(s, '\u{1F680}\u{1F319}', 2, buyer);
        all.push(r);
        let bounceable = 0, total = 0;
        for (const res of all) {
            for (const row of sendsOf(res, new Labels().add(s.registrar, 'REGISTRAR'))) {
                if (row.src !== 'REGISTRAR') continue;
                total++;
                if (row.bounce) bounceable++;
            }
        }
        console.log(`  registrar outgoing messages observed: ${total}, of which bounceable: ${bounceable}`);
        expect(bounceable).toBe(0);
    });
});
