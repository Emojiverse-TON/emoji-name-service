// R25-B — `isReserved` is never cleared by `AdoptItem` (R25-5), and whether
// clearing it hands anybody a new right.
//
// The flag does two things at once (R7-5): it makes the item permanently
// NON-TRANSFERABLE (`AskTransfer` throws 403) and it acts as an unconditional
// reassignment licence in the first-init guard. R8-11 then fixed it to
// write-once ON / always-clearable OFF. `AdoptItem` deliberately touches
// neither it, nor `content`, nor `label`, because the registrar holds none of
// the three and the op is permissionless.
//
// So the question is NOT "is the flag security-relevant" — it is. It is: does
// clearing it on an OWNER CHANGE inside `adopt` grant any authority that the
// ordinary (non-adopt) mint does not already grant? Everything below is a
// negative control for that question, driven on the shipped build first so the
// BEFORE column is real.
import { describe, it, expect } from 'vitest';
import { beginCell } from '@ton/core';
import { stackV, wireV } from './_stackv';
import {
    register, GRAM, exitOrRefusal, balanceOf, g, conformantTransfer,
} from '../round18/item/_r18';
import { mintBody } from '../../wrappers/EmojiNft';
import {
    regNameHash, uriSuffixCell, adoptItemBody, adminImportBody, signAttestationV2, ATT_PURPOSE,
} from '../../wrappers/EmojiRegistrarV4';

const NAME_R = '\u{1F451}\u{1F48E}';           // the "foundation single"
const ADOPT_VALUE = GRAM('0.6');               // ≥ the post-fix floor; the pre-fix floor is 0.1

async function readRecord(bc: any, item: any) {
    const r = await bc.runGetMethod(item, 'get_name_record', []);
    const s = r.stackReader;
    return { expiresAt: s.readNumber(), isReserved: s.readBoolean(), withinGrace: s.readBoolean() };
}
async function readOwner(bc: any, item: any) {
    const s = (await bc.runGetMethod(item, 'get_nft_data', [])).stackReader;
    s.readBoolean(); s.readBigNumber(); s.readAddressOpt();
    return s.readAddressOpt();
}
async function readNonce(bc: any, item: any) {
    const s = (await bc.runGetMethod(item, 'get_tier', [])).stackReader;
    s.readNumber(); return s.readNumber();
}

/**
 * R25-5's cohort, exactly: a foundation single seeded through the COLLECTION's
 * admin door (which the registrar knows nothing about — `NameRecord` dropped
 * `isReserved` in the July-23 simplification), whose nameHash is then bought at
 * the registrar during the window in which the registrar is not yet pointed at
 * the collection, so the issuance mint never lands.
 */
async function seededThenSold() {
    const s = await stackV({ wire: false });
    const alice = await s.bc.treasury('r25b-alice');
    const h = regNameHash(NAME_R);
    const item = s.itemAddr(h);
    // the foundation seeds the reserved single: expiresAt 0 (never expires),
    // isReserved true, syncNonce 0 (R13X-2 stamps 0 on an admin-originated mint)
    await s.admin.send({ to: s.collection, value: GRAM('0.5'),
        body: mintBody({ nameHash: h, owner: s.admin.address, expiresAt: 0, isReserved: true,
                         emojiCount: 2, syncNonce: 0, individualContent: uriSuffixCell(NAME_R) }) });
    // ...and the same hash is sold at the registrar while the collection is unwired
    await register(s as any, NAME_R, 2, alice, 1);
    await wireV(s);
    return { s, alice, h, item };
}


/** AdminImport of a RESERVED single owned by the foundation (R14-4b's path — the
 *  only door that carries a meaningful `isReserved` to the item). */
async function importReserved(s: any, h: bigint) {
    const content = uriSuffixCell(NAME_R);
    return s.admin.send({ to: s.registrar, value: GRAM('1'), body: adminImportBody({
        nameHash: h, owner: s.admin.address, expiresAt: (s.bc.now as number) + 31_536_000,
        emojiCount: 2, isReserved: true, name: NAME_R, content,
        signature: signAttestationV2(h, 2, content, s.signer.secretKey,
            (s.bc.now as number) + 900, s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport),
    }) });
}

describe('R25-B1 — the finding, and the fix', () => {
    it('seeded reserved -> publicly sold -> AdoptItem: the buyer can now move her own name', async () => {
        const { s, alice, h, item } = await seededThenSold();
        const pre = await readRecord(s.bc, item);
        const preOwner = await readOwner(s.bc, item);
        const healer = await s.bc.treasury('r25b-healer');
        const r = await healer.send({ to: s.registrar, value: ADOPT_VALUE, body: adoptItemBody(h) });
        expect(exitOrRefusal(r, s.registrar)).toBe(0);
        const post = await readRecord(s.bc, item);
        const owner = await readOwner(s.bc, item);
        console.log(`\n  before adopt: owner ${preOwner?.equals(s.admin.address) ? 'FOUNDATION' : 'other'}`
            + `, isReserved ${pre.isReserved}, nonce ${await readNonce(s.bc, item)}`);
        console.log(`  after  adopt: owner ${owner?.equals(alice.address) ? 'ALICE (the buyer)' : 'other'}`
            + `, isReserved ${post.isReserved}`);
        expect(owner!.equals(alice.address)).toBe(true);
        const bob = await s.bc.treasury('r25b-bob');
        const t = await alice.send({ to: item, value: GRAM('0.1'),
            body: conformantTransfer(bob.address, alice.address) });
        console.log(`  Alice sells her own name -> exit ${exitOrRefusal(t, item)}`
            + `  (403 = ERR_RESERVED before R25-5, 0 after)  owner now `
            + `${(await readOwner(s.bc, item))!.equals(bob.address) ? 'BOB' : 'ALICE'}`);
        // The flag was cleared by the adopt, on the owner change, and only there.
        expect(post.isReserved).toBe(false);
        expect(exitOrRefusal(t, item)).toBe(0);
        expect((await readOwner(s.bc, item))!.equals(bob.address)).toBe(true);
    }, 900_000);
});

describe('R25-B2 — the negative controls a clear-on-owner-change must survive', () => {
    it('N1: a name the FOUNDATION still holds in the registry cannot have its flag cleared', async () => {
        // Foundation seeds the reserved single AND holds the registry record, but
        // the two are out of step (item nonce 0 from the admin door, registry
        // nonce from the import). A stranger adopts: `msg.owner` is read from the
        // REGISTRY, so it is the foundation, so `ownerChanged` is false.
        const s = await stackV();
        const h = regNameHash(NAME_R);
        const item = s.itemAddr(h);
        await importReserved(s, h);
        // and re-stamp the item from the collection's admin door: nonce 0, reserved
        await s.admin.send({ to: s.collection, value: GRAM('0.5'),
            body: mintBody({ nameHash: h, owner: s.admin.address, expiresAt: 0, isReserved: true,
                             emojiCount: 2, syncNonce: 0, individualContent: uriSuffixCell(NAME_R) }) });
        const pre = await readRecord(s.bc, item);
        const preNonce = await readNonce(s.bc, item);
        const mallory = await s.bc.treasury('r25b-mallory');
        const r = await mallory.send({ to: s.registrar, value: ADOPT_VALUE, body: adoptItemBody(h) });
        const post = await readRecord(s.bc, item);
        const owner = await readOwner(s.bc, item);
        console.log(`\n  N1 foundation-held: item nonce ${preNonce} vs registry (out of step),`
            + ` isReserved ${pre.isReserved} -> ${post.isReserved}`);
        console.log(`     adopt exit ${exitOrRefusal(r, s.registrar)},`
            + ` owner ${owner?.equals(s.admin.address) ? 'STILL FOUNDATION' : 'MOVED'}`);
        expect(owner!.equals(s.admin.address)).toBe(true);
        expect(post.isReserved).toBe(true);        // must hold BEFORE and AFTER the fix
    }, 900_000);

    it('N2: an IN-SYNC reserved item is not adoptable at all', async () => {
        const s = await stackV();
        const h = regNameHash(NAME_R);
        const item = s.itemAddr(h);
        await importReserved(s, h);
        const pre = await readRecord(s.bc, item);
        const mallory = await s.bc.treasury('r25b-mallory2');
        const r = await mallory.send({ to: s.registrar, value: ADOPT_VALUE, body: adoptItemBody(h) });
        const itemTx = r.transactions.filter((t: any) =>
            t.inMessage?.info?.dest?.toString?.() === item.toString());
        const exits = itemTx.map((t: any) => t.description?.computePhase?.exitCode);
        const post = await readRecord(s.bc, item);
        console.log(`\n  N2 in-sync reserved: item exits ${JSON.stringify(exits)}`
            + `  (409 = ERR_ALREADY_IN_SYNC), isReserved ${pre.isReserved} -> ${post.isReserved}`);
        expect(post.isReserved).toBe(true);
        expect(exits[exits.length - 1]).not.toBe(0);
    }, 900_000);

    it('N3: no registry record -> AdoptItem refuses before it can reach the item', async () => {
        const s = await stackV();
        const h = regNameHash(NAME_R);
        const item = s.itemAddr(h);
        await s.admin.send({ to: s.collection, value: GRAM('0.5'),
            body: mintBody({ nameHash: h, owner: s.admin.address, expiresAt: 0, isReserved: true,
                             emojiCount: 2, syncNonce: 0, individualContent: uriSuffixCell(NAME_R) }) });
        const mallory = await s.bc.treasury('r25b-mallory3');
        const r = await mallory.send({ to: s.registrar, value: ADOPT_VALUE, body: adoptItemBody(h) });
        const post = await readRecord(s.bc, item);
        console.log(`\n  N3 unregistered hash: adopt exit ${exitOrRefusal(r, s.registrar)}`
            + `  (450 = ERR_NAME_NOT_FOUND), isReserved ${post.isReserved}`);
        expect(post.isReserved).toBe(true);
        expect(exitOrRefusal(r, s.registrar)).not.toBe(0);
    }, 900_000);

    it('N4: the ordinary NON-adopt mint ALREADY clears the flag on the same input', async () => {
        // This is the whole argument. Whoever can make `names[h].owner != the
        // item's owner` can reach the item through the ORDINARY issuance path,
        // which clears the flag today. Adopt only matters when that path failed.
        const s = await stackV();                 // wired from the start
        const alice = await s.bc.treasury('r25b-alice2');
        const h = regNameHash(NAME_R);
        const item = s.itemAddr(h);
        await s.admin.send({ to: s.collection, value: GRAM('0.5'),
            body: mintBody({ nameHash: h, owner: s.admin.address, expiresAt: 0, isReserved: true,
                             emojiCount: 2, syncNonce: 0, individualContent: uriSuffixCell(NAME_R) }) });
        const pre = await readRecord(s.bc, item);
        await register(s as any, NAME_R, 2, alice, 1);
        const post = await readRecord(s.bc, item);
        const owner = await readOwner(s.bc, item);
        console.log(`\n  N4 seeded reserved -> ORDINARY public registration (collection wired):`);
        console.log(`     isReserved ${pre.isReserved} -> ${post.isReserved},`
            + ` owner ${owner?.equals(alice.address) ? 'ALICE' : 'foundation'}`);
        console.log(`     => a reserved seed is NOT protected from public registration today;`);
        console.log(`        the flag is a non-transferability marker, not a reservation.`);
        expect(owner!.equals(alice.address)).toBe(true);
        expect(post.isReserved).toBe(false);
        const bob = await s.bc.treasury('r25b-bob2');
        const t = await alice.send({ to: item, value: GRAM('0.1'),
            body: conformantTransfer(bob.address, alice.address) });
        console.log(`     and Alice can sell it: exit ${exitOrRefusal(t, item)}`);
        expect(exitOrRefusal(t, item)).toBe(0);
    }, 900_000);

    it('N5: a squatter shell cannot pre-set the flag — isReserved is hashed into the address', async () => {
        // itemInitStateCell writes isReserved = false and that cell IS the address
        // preimage, so an attacker deploying a 0.06 GRAM shell at a name's derived
        // address cannot choose the flag; any other value gives a different address.
        const { itemInitStateCell, itemAddress } = await import('../../wrappers/EmojiNft');
        const { ITEM_CODE } = await import('../../tests/_fixture');
        const s = await stackV();
        const h = regNameHash(NAME_R);
        const genuine = itemInitStateCell(h, s.collection);
        const canonical = itemAddress(ITEM_CODE(), h, s.collection);
        // flip the isReserved bit: 256 index + 267 collection + 267 owner(addr_none is 2) ...
        // rather than bit-surgery, assert the documented layout has the bit as FALSE
        const sl = genuine.beginParse();
        sl.loadUintBig(256); sl.loadAddress(); sl.loadMaybeAddress();
        sl.loadUint(32);
        const reservedBit = sl.loadBit();
        console.log(`\n  N5 genesis isReserved bit = ${reservedBit}; derived address `
            + `${canonical.equals(s.itemAddr(h)) ? 'matches the rig' : 'DIFFERS'}`);
        expect(reservedBit).toBe(false);
        expect(canonical.equals(s.itemAddr(h))).toBe(true);
    }, 900_000);
});
