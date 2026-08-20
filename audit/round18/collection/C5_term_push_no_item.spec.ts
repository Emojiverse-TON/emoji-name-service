// R18-C5 — R17-19 / bounce-B6. A term push at a name with no item.
//
// THE BRIEF ASKED FOR StateInit ON THIS RELAY, "so the value is recoverable by a
// later mint and the shape is symmetric with Mint". This file is the measurement
// that argued the other way, and it is here so the decision can be re-checked
// rather than taken on trust.
//
//   E1  the defect, as R17-19 measured it: value came to rest at an address with
//       no code, non-bounceable, with nothing in the transaction graph saying so.
//   E2  THE PREMISE IS ALREADY TRUE WITHOUT StateInit. Value parked at an uninit
//       address is part of that account's balance, and a later Mint deploys code
//       over it and keeps every nanoton. Nothing was ever at risk of being burnt,
//       so StateInit buys no recoverability.
//   E3  WHAT StateInit WOULD COST. A StateInit-carrying message whose compute
//       phase throws still commits the deploy: the account is left ACTIVE with a
//       null owner. That is R17-1's measured shell — "STRICT TEP-62 reader: stack
//       decode threw: Not a cell: null" — and attaching StateInit here would mint
//       one at every name a failed term push touches.
//   E4  what shipped instead: BounceMode.Only256BitsOfBody. The value goes home
//       and the failure is a transaction, not a silence.
//
// E5-E7 are the over-fix controls: the happy path is byte-for-byte unchanged, and
// `Mint` still carries its StateInit.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell } from '@ton/core';
import {
    deployStack, GRAM, YEAR, E, N, Stack, internal,
    exitOf, itemData, itemTerm, accType, bal, sendFrom, itemInit, txsTo, bouncedTo,
    uriSuffixCell, regNameHash, g,
} from './_r18';

const NAME = '\u{1F680}\u{1F319}';
const GHOST = '\u{1F47B}\u{1F480}';    // 👻💀 — never minted

describe('R18-C5 — R17-19: the term push to a never-minted item', () => {
    let s: Stack & { admin: any };
    let alice: any;

    beforeEach(async () => {
        s = await deployStack();
        alice = await s.bc.treasury('alice');
    });

    it('E1 — the push is refused where it should be, and the value does NOT come to rest at the dead address', async () => {
        const h = regNameHash(GHOST);
        const item = s.itemAddr(h);
        const collBefore = await bal(s.bc, s.collection);
        expect(await accType(s.bc, item)).not.toBe('active');

        const r = await sendFrom(s.bc, s.registrar, s.collection, GRAM('0.1'),
            N.updateExpiryBody({ nameHash: h, newExpiresAt: s.bc.now! + YEAR, syncNonce: 1 }));

        const itemTxs = txsTo(r, item);
        console.log(`[E1] collection exit ${exitOf(r, s.collection)}, item txs ${itemTxs.length}, ` +
            `item account ${await accType(s.bc, item)}, item balance ${g(await bal(s.bc, item))}`);
        console.log(`[E1] bounce delivered back to the collection: ${bouncedTo(r, s.collection)} ` +
            `(R17-19 measured: no bounce, 0.0478 GRAM parked at the dead address)`);
        console.log(`[E1] collection balance ${g(collBefore)} -> ${g(await bal(s.bc, s.collection))}`);

        expect(exitOf(r, s.collection)).toBe(0);
        expect(await accType(s.bc, item)).not.toBe('active');
        expect(await bal(s.bc, item)).toBe(0n);       // nothing parked
        expect(bouncedTo(r, s.collection)).toBe(true); // and the failure is in the graph
    });

    it('E2 — the StateInit premise: value at an uninit address is ALREADY recoverable by a later mint', async () => {
        // The reason StateInit was proposed was recoverability. Measured: it is not
        // needed for that. A bare value transfer to the derived address parks the
        // coins in an uninit account, and the later Mint deploys straight over them.
        const h = regNameHash(NAME);
        const item = s.itemAddr(h);
        await alice.send({ to: item, value: GRAM('0.25'), bounce: false });
        const parked = await bal(s.bc, item);
        console.log(`[E2] bare transfer to the derived address: account ${await accType(s.bc, item)}, ` +
            `balance ${g(parked)}`);
        expect(await accType(s.bc, item)).toBe('uninit');
        expect(parked).toBeGreaterThan(GRAM('0.2'));

        const m = await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: N.mintBody({ nameHash: h, owner: alice.address, expiresAt: s.bc.now! + YEAR,
                isReserved: false, emojiCount: 2, individualContent: uriSuffixCell(NAME) }) });
        const after = await bal(s.bc, item);
        console.log(`[E2] later Mint: collection ${exitOf(m, s.collection)}, item ${exitOf(m, item)}, ` +
            `account ${await accType(s.bc, item)}, balance ${g(parked)} -> ${g(after)} ` +
            `(the parked value survived the deploy)`);
        expect(exitOf(m, item)).toBe(0);
        expect(await accType(s.bc, item)).toBe('active');
        expect(after).toBeGreaterThan(parked);
        expect((await itemData(s.bc, item)).owner!.toString()).toBe(alice.address.toString());
    });

    it('E3 — the StateInit cost: a deploy whose compute throws still leaves an ACTIVE null-owner shell', async () => {
        // Pure TVM semantics, measured on the item this relay would target. The body
        // is one the item refuses (UpdateExpiry from a non-collection sender), which
        // is exactly the shape of a term push that should not have been sent.
        const h = regNameHash(GHOST);
        const item = s.itemAddr(h);
        const r = await s.bc.sendMessage(internal({
            from: alice.address, to: item, value: GRAM('0.1'), bounce: false,
            stateInit: itemInit(h, s.collection),
            body: N.itemUpdateExpiryBody({ newExpiresAt: s.bc.now! + YEAR, authoritative: true }),
        }));
        const d = await itemData(s.bc, item);
        console.log(`[E3] StateInit + a body the item refuses: item exit ${exitOf(r, item)} ` +
            `(402 ERR_NOT_COLLECTION), account ${await accType(s.bc, item)}, ` +
            `balance ${g(await bal(s.bc, item))}, owner ${d.owner}`);
        console.log(`[E3] -> attaching StateInit to UpdateExpiryReq would mint exactly this shell ` +
            `at every name a failed term push touches (R17-1: "STRICT TEP-62 reader: ` +
            `stack decode threw: Not a cell: null")`);
        expect(exitOf(r, item)).toBe(E.ITEM_NOT_COLLECTION);
        expect(await accType(s.bc, item)).toBe('active');   // the deploy COMMITTED
        expect(d.owner).toBeNull();
        expect(d.init).toBe(false);                          // TEP-62 "not initialised"
    });

    it('E4 — the bounce is informative: the whole 161-bit body fits in Only256BitsOfBody', async () => {
        const h = regNameHash(GHOST);
        const body = N.updateExpiryBody({ nameHash: h, newExpiresAt: s.bc.now! + YEAR, syncNonce: 1 });
        // op(32) + queryId(64) + newExpiresAt(32) + authoritative(1) + syncNonce(32)
        // = 161 bits on the FORWARDED body, well inside the 256-bit bounce window.
        const fwdBits = 32 + 64 + 32 + 1 + 32;
        console.log(`[E4] UpdateExpiryFwd is ${fwdBits} bits; Only256BitsOfBody carries ` +
            `0xFFFFFFFF + 256 bits, so the bounce is complete (unlike the registrar's ` +
            `256-bit-nameHash leg, R17-1)`);
        expect(fwdBits).toBeLessThanOrEqual(256);
        const r = await sendFrom(s.bc, s.registrar, s.collection, GRAM('0.1'), body);
        const bounces = txsTo(r, s.collection).filter(t => t.bounced);
        expect(bounces.length).toBe(1);
        console.log(`[E4] bounce returned ${g(bounces[0].inValue)} GRAM to the collection`);
        expect(bounces[0].inValue!).toBeGreaterThan(0n);
    });

    it('E5 [control] — the happy path is unchanged: no bounce, value stays with the item', async () => {
        const h = regNameHash(NAME);
        const item = s.itemAddr(h);
        await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: N.mintBody({ nameHash: h, owner: alice.address, expiresAt: s.bc.now! + YEAR,
                isReserved: false, emojiCount: 2, individualContent: uriSuffixCell(NAME) }) });
        const before = await bal(s.bc, item);
        // R23-5: the item writes `expiresAt` only for the issuance it holds, and
        // R13X-2 stamps an ADMIN-originated Mint (the seed above) with syncNonce
        // **0** — so 0 is this item's issuance. The `1` this line carried never
        // matched and only landed because the term write used to be unconditional.
        // E1's `1` is untouched: that push never reaches an item at all.
        const r = await sendFrom(s.bc, s.registrar, s.collection, GRAM('0.1'),
            N.updateExpiryBody({ nameHash: h, newExpiresAt: s.bc.now! + 3 * YEAR, syncNonce: 0 }));
        const after = await bal(s.bc, item);
        console.log(`[E5] minter extend on a live item: collection ${exitOf(r, s.collection)}, ` +
            `item ${exitOf(r, item)}, bounce ${bouncedTo(r, s.collection)}, ` +
            `item balance ${g(before)} -> ${g(after)}`);
        expect(exitOf(r, item)).toBe(0);
        expect(bouncedTo(r, s.collection)).toBe(false);
        expect(after).toBeGreaterThan(before);
        expect((await itemTerm(s.bc, item)).expiresAt).toBe(s.bc.now! + 3 * YEAR);
    });

    it('E6 [control] — Mint still carries StateInit and still deploys', async () => {
        const h = regNameHash(GHOST);
        const item = s.itemAddr(h);
        expect(await accType(s.bc, item)).not.toBe('active');
        const m = await sendFrom(s.bc, s.registrar, s.collection, GRAM('0.3'),
            N.mintBody({ nameHash: h, owner: alice.address, expiresAt: s.bc.now! + YEAR,
                isReserved: false, emojiCount: 2, syncNonce: 1, individualContent: uriSuffixCell(GHOST) }));
        console.log(`[E6] minter Mint at a never-minted name: item ${exitOf(m, item)}, ` +
            `account ${await accType(s.bc, item)}`);
        expect(exitOf(m, item)).toBe(0);
        expect(await accType(s.bc, item)).toBe('active');
        expect((await itemData(s.bc, item)).init).toBe(true);
    });

    it('E7 [control] — a failed relay onto a LIVE item returns the value rather than sinking it', async () => {
        // The other failure the bounce now covers: the item refuses a SHORTENING
        // (414). Before, the relay's gas stayed at the item; now it goes home. No
        // state moves either way — this is a value-path change on a failure path only.
        const h = regNameHash(NAME);
        const item = s.itemAddr(h);
        await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: N.mintBody({ nameHash: h, owner: alice.address, expiresAt: s.bc.now! + 2 * YEAR,
                isReserved: false, emojiCount: 2, individualContent: uriSuffixCell(NAME) }) });
        const term = (await itemTerm(s.bc, item)).expiresAt;
        const r = await sendFrom(s.bc, s.registrar, s.collection, GRAM('0.1'),
            N.updateExpiryBody({ nameHash: h, newExpiresAt: s.bc.now! + 60, syncNonce: 1 }));
        console.log(`[E7] minter shorten attempt: item ${exitOf(r, item)} (414), ` +
            `bounce back to collection ${bouncedTo(r, s.collection)}, term unchanged ` +
            `${(await itemTerm(s.bc, item)).expiresAt === term}`);
        expect(exitOf(r, item)).toBe(E.ITEM_NOT_EXTEND);
        expect(bouncedTo(r, s.collection)).toBe(true);
        expect((await itemTerm(s.bc, item)).expiresAt).toBe(term);
    });
});
