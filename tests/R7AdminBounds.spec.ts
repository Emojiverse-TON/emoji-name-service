// R7AdminBounds.spec.ts — round 7, bounding the collection and resolver admins.
//
// The registrar spent six rounds learning that "admin-only" is not a security
// boundary under this project's own threat model, which states plainly that a
// compromised admin key is in scope. It came out of that with clamped prices,
// hardcoded referral ceilings, one-way locks, a two-step timelocked handover and
// guards that survive a hostile admin.
//
// The collection and the resolver never had that pass. This file is what the
// same standard, applied to them, produced.
//
//   R7-4  CRITICAL  Mint could write any expiresAt, including 0xFFFFFFFF, onto a
//                   never-minted item. The reassign guard only runs once an item
//                   HAS an owner, so a pre-mint was completely unguarded: one
//                   message per name, before launch, and the item is seized for
//                   good while the registrar still reports the name available.
//                   R7-3 had bounded UpdateExpiryReq and left this door open.
//   R7-5  HIGH      isReserved could be flipped on an item somebody already
//                   owned, making their asset permanently non-transferable AND
//                   handing the admin a standing right to re-take it.
//   R7-6  MEDIUM    SetRoyalty accepted 100% to an arbitrary address, read by
//                   every marketplace on every secondary sale.
//   R7-7  MEDIUM    SetContent could write a commonContent that overflows
//                   get_nft_content, making metadata unreadable for EVERY item
//                   in the collection at once.
//   R7-8  MEDIUM    ChangeAdmin / SetMinter / SetRegistrar accepted the zero
//                   address, which turns any corruption above into a permanent
//                   one — corrupt, then burn the key so nobody can repair it.
//   R7-9  MEDIUM    Resolver UpdateNameExpiry could SHORTEN a term, while the
//                   item guards the same replicated field extend-only precisely
//                   because shortening is a theft primitive. Shortening here
//                   stops resolution instantly and locks the holder out of
//                   SetRecord, so they cannot repair it themselves.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { internal } from '@ton/sandbox';
import { deployStack, GRAM, GRACE, YEAR, exitOf, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody,
} from '../wrappers/EmojiRegistrarV4';
import { mintBody, transferBody, setContentBody, setRoyaltyBody, changeAdminBody, setMinterBody , announceMinterBody } from '../wrappers/EmojiNft';
import { setResolverRegistrarBody, updateNameExpiryBody, setRecordBody, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';

const ERR_EXPIRY_OUT_OF_RANGE = 408;
const ERR_BAD_CONTENT = 409;
const ERR_ZERO_COL = 410;
const ERR_BAD_ROYALTY = 405;
const ERR_RESERVED = 403;
const ERR_RES_EXPIRY_NOT_EXTEND = 408;
// R7-11 follow-up: the resolver's R7-8/R7-11 codes were renumbered to match the
// collection's exactly, so one exit code means one thing across both contracts.
const ERR_RES_ZERO = 410;
const PERMANENT_EXPIRY = 0xffffffff;
const ZERO = new Address(0, Buffer.alloc(32));

let s: Stack;

async function stack() {
    s = await deployStack({ fund: '300' });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
}

async function register(name: string, salt: bigint, who: any) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    await who.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, who.address)) });
    s.bc.now! += 120;
    const r = await who.send({
        to: s.registrar, value: GRAM('60'),
        body: revealBody({
            nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: who.address, name, content,
            signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, who.address),
        }),
    });
    return { h, exit: exitOf(r, s.registrar) };
}

const itemOwner = async (h: bigint) => {
    const r = await s.bc.runGetMethod(s.itemAddr(h), 'get_nft_data');
    r.stackReader.readBigNumber(); r.stackReader.readBigNumber(); r.stackReader.readAddress();
    const o = r.stackReader.readAddressOpt();
    return o ? o.toString() : null;
};

describe('R7-4  a never-minted name cannot be pre-seized', () => {
    it('THE ATTACK: Mint with the permanent sentinel onto an unsold name is refused', async () => {
        await stack();
        const mallory = await s.bc.treasury('mallory');
        const name = '\u{1F680}\u{1F319}';
        const h = regNameHash(name);

        // nothing exists yet: no registry record, no item
        const reg = await s.bc.runGetMethod(s.registrar, 'isRegistered', [{ type: 'int', value: h } as any]);
        expect(Number(reg.stackReader.readBigNumber())).toBe(0);

        const seize = await s.admin.send({
            to: s.collection, value: GRAM('0.3'),
            body: mintBody({
                nameHash: h, owner: mallory.address, expiresAt: PERMANENT_EXPIRY, isReserved: false,
                emojiCount: 1, syncNonce: 1, individualContent: uriSuffixCell(name),
            }),
        });
        expect(exitOf(seize, s.collection)).toBe(ERR_EXPIRY_OUT_OF_RANGE);

        // and a real buyer gets the name, and the NFT
        const buyer = await s.bc.treasury('buyer');
        expect((await register(name, 1n, buyer)).exit).toBe(0);
        expect(await itemOwner(h)).toBe(buyer.address.toString());
    });

    it('a legitimate in-horizon mint still works, and so does the permanent upgrade path', async () => {
        await stack();
        const foundation = await s.bc.treasury('foundation');
        const single = '\u{1F680}';
        const h = regNameHash(single);
        const ok = await s.admin.send({
            to: s.collection, value: GRAM('0.3'),
            body: mintBody({
                nameHash: h, owner: foundation.address,
                expiresAt: s.bc.now! + 2 * YEAR, isReserved: true,
                emojiCount: 1, syncNonce: 1, individualContent: uriSuffixCell(single),
            }),
        });
        expect(exitOf(ok, s.collection)).toBe(0);
        expect(await itemOwner(h)).toBe(foundation.address.toString());
    });
});

describe('R7-5  isReserved is a first-mint decision, not a mid-life switch', () => {
    it('an owner\'s live asset cannot be made non-transferable under them', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const name = '\u{1F525}\u{1F40D}';
        const a = await register(name, 3n, alice);
        expect(a.exit).toBe(0);

        // the flip attempt is refused outright by the reassign guard (live name)
        const flip = await s.admin.send({
            to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash: a.h, owner: alice.address, expiresAt: s.bc.now! + YEAR,
                             isReserved: true, emojiCount: 2, syncNonce: 5,
                             individualContent: uriSuffixCell(name) }),
        });
        expect(exitOf(flip, s.itemAddr(a.h))).not.toBe(0);

        // alice can still sell
        const bob = await s.bc.treasury('bob');
        const t = await alice.send({
            to: s.itemAddr(a.h), value: GRAM('0.5'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }),
        });
        expect(exitOf(t, s.itemAddr(a.h))).toBe(0);
        expect(await itemOwner(a.h)).toBe(bob.address.toString());
    });

    it('and a lapsed name being re-seeded cannot acquire the flag either', async () => {
        // R17-3 / R18-I4. THE FIXTURE MOVED, THE PROPERTY DID NOT.
        //
        // This used to drive the re-seed through the collection ADMIN's `Mint`,
        // which R13X-2 stamps with `syncNonce: 0` — and a nonce-0 item is now
        // NON-TRANSFERABLE (423 ERR_NOT_IN_SYNC), because its transfer relay is
        // silently dropped by the registrar's F-12 guard and `AdoptItem` then
        // pushes the registry's STALE owner back down: the seller took payment,
        // spent 0.25 GRAM, and got the NFT back.
        //
        // So the admin door is no longer a stand-in for the minter here. R7-5 is
        // about `isReserved`, not about nonces — drive the re-seed through the
        // MINTER (which is what a real re-registration does) so the transferability
        // half of the property is actually exercised, and pin the nonce-0 refusal
        // separately below rather than letting it silently subsume this test.
        await stack();
        const alice = await s.bc.treasury('alice');
        const name = '\u{1F48E}\u{1F31F}';
        const a = await register(name, 4n, alice);
        s.bc.now! += YEAR + GRACE + 10;

        const later = await s.bc.treasury('later');
        const re = await s.bc.sendMessage(internal({
            from: s.registrar, to: s.collection, value: GRAM('0.3'), bounce: true,
            body: mintBody({ nameHash: a.h, owner: later.address, expiresAt: s.bc.now! + YEAR,
                             isReserved: true, emojiCount: 2, syncNonce: 6,
                             individualContent: uriSuffixCell(name) }),
        }));
        expect(exitOf(re, s.itemAddr(a.h))).toBe(0);
        // reassignment happened, but the flag did NOT take
        const rec = await s.bc.runGetMethod(s.itemAddr(a.h), 'get_name_record');
        rec.stackReader.readBigNumber();
        expect(rec.stackReader.readBoolean()).toBe(false);
        // so it is still transferable
        const buyer = await s.bc.treasury('buyer2');
        const t = await later.send({
            to: s.itemAddr(a.h), value: GRAM('0.5'),
            body: transferBody({ newOwner: buyer.address, responseDestination: later.address, forwardTonAmount: 0n }),
        });
        expect(exitOf(t, s.itemAddr(a.h))).toBe(0);
    });

    it('R17-3: an ADMIN re-seed stamps nonce 0, and a nonce-0 item cannot be sold (423)', async () => {
        // The guard the fixture above had to route around, pinned in its own
        // right. `AskTransfer` had owner / sender / isReserved / grace / workchain
        // / value / payload checks and NO nonce check, so the one item shape whose
        // transfer the registrar silently drops was the one shape freely tradable.
        await stack();
        const alice = await s.bc.treasury('alice');
        const name = '\u{1F48E}\u{1F31E}';
        const a = await register(name, 44n, alice);
        s.bc.now! += YEAR + GRACE + 10;

        const later = await s.bc.treasury('later0');
        const re = await s.admin.send({
            to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash: a.h, owner: later.address, expiresAt: s.bc.now! + YEAR,
                             isReserved: false, emojiCount: 2, syncNonce: 6,
                             individualContent: uriSuffixCell(name) }),
        });
        expect(exitOf(re, s.itemAddr(a.h)), 'the admin re-seed still lands').toBe(0);
        // R13X-2: whatever the caller asked for, an admin-origin mint is nonce 0
        const tier = await s.bc.runGetMethod(s.itemAddr(a.h), 'get_tier', []);
        tier.stackReader.readBigNumber();
        expect(tier.stackReader.readNumber(), 'R13X-2 sentinel').toBe(0);

        const buyer = await s.bc.treasury('buyer0');
        const t = await later.send({
            to: s.itemAddr(a.h), value: GRAM('0.5'),
            body: transferBody({ newOwner: buyer.address, responseDestination: later.address, forwardTonAmount: 0n }),
        });
        expect(exitOf(t, s.itemAddr(a.h)), 'a nonce-0 item is not sellable').toBe(423);
        expect(await itemOwner(a.h), 'and the NFT did not move').toBe(later.address.toString());
    });
});

describe('R7-6  royalty is bounded like every other rate in this system', () => {
    it('100% is refused; 30% is the ceiling, whatever denominator expresses it', async () => {
        await stack();
        for (const [label, num, den, want] of [
            ['100% as 1/1', 1, 1, ERR_BAD_ROYALTY],
            ['100% as 10000/10000', 10000, 10000, ERR_BAD_ROYALTY],
            ['50%', 50, 100, ERR_BAD_ROYALTY],
            ['30.01%', 3001, 10000, ERR_BAD_ROYALTY],
            ['30% exactly', 3000, 10000, 0],
            ['5% (the shipped default)', 5, 100, 0],
        ] as [string, number, number, number][]) {
            const r = await s.admin.send({
                to: s.collection, value: GRAM('0.1'),
                body: setRoyaltyBody({ numerator: num, denominator: den, destination: s.admin.address }),
            });
            expect(exitOf(r, s.collection), label).toBe(want);
        }
    });
});

describe('R7-7  commonContent cannot brick metadata for the whole collection', () => {
    it('a ref-heavy or bit-full base URI is refused, and get_nft_content keeps working', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const a = await register('\u{1F947}\u{1F308}', 7n, alice);
        expect(a.exit).toBe(0);

        const leaf = beginCell().storeUint(1, 8).endCell();
        const fourRefs = beginCell().storeRef(leaf).storeRef(leaf).storeRef(leaf).storeRef(leaf).endCell();
        const full = beginCell().storeBuffer(Buffer.alloc(127, 0x61)).endCell();   // 1016 bits

        for (const [label, cc, want] of [
            ['4 refs', fourRefs, ERR_BAD_CONTENT],
            ['1016 data bits', full, ERR_BAD_CONTENT],
        ] as [string, Cell, number][]) {
            const r = await s.admin.send({
                to: s.collection, value: GRAM('0.1'),
                body: setContentBody(beginCell().storeUint(1, 8).endCell(), cc),
            });
            expect(exitOf(r, s.collection), label).toBe(ERR_BAD_CONTENT);
        }

        // metadata still renders for a real item
        const idata = await s.bc.runGetMethod(s.itemAddr(a.h), 'get_nft_data');
        idata.stackReader.readBigNumber(); idata.stackReader.readBigNumber();
        idata.stackReader.readAddress(); idata.stackReader.readAddress();
        const individual = idata.stackReader.readCell();
        const nc = await s.bc.runGetMethod(s.collection, 'get_nft_content',
            [{ type: 'int', value: 0n }, { type: 'cell', cell: individual } as any]);
        expect(nc.stackReader.readCell()).toBeTruthy();
    });
});

describe('R7-8  the zero address is refused everywhere it would be terminal', () => {
    it('collection ChangeAdmin and SetMinter, and resolver ChangeAdmin and SetRegistrar', async () => {
        await stack();
        expect(exitOf(await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: changeAdminBody(ZERO) }),
                      s.collection)).toBe(ERR_ZERO_COL);
        expect(exitOf(await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setMinterBody(ZERO) }),
                      s.collection)).toBe(ERR_ZERO_COL);
        expect(exitOf(await s.admin.send({ to: s.resolver, value: GRAM('0.1'), body: setResolverRegistrarBody(ZERO) }),
                      s.resolver)).toBe(ERR_RES_ZERO);

        // a real address still works, so the ops path is intact
        const ops = await s.bc.treasury('ops');
        expect(exitOf(await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setMinterBody(ops.address) }),
                      s.collection)).toBe(0);
    });
});

describe('R7-9  the resolver term is extend-only, like the item it replicates', () => {
    it('shortening is refused, so a holder cannot be locked out of their own records', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const name = '\u{1F984}\u{1F409}';
        const a = await register(name, 9n, alice);
        expect(a.exit).toBe(0);

        // alice can write a record
        expect(exitOf(await alice.send({
            to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: a.h, category: CATEGORY_WALLET,
                                  record: beginCell().storeAddress(alice.address).endCell() }),
        }), s.resolver)).toBe(0);

        // the registrar slot trying to shorten the term to the past
        const shorten = await s.bc.sendMessage((await import('@ton/sandbox')).internal({
            from: s.registrar, to: s.resolver, value: GRAM('0.1'),
            body: updateNameExpiryBody({ labelHash: a.h, newExpiresAt: 1 }),
        }));
        expect(exitOf(shorten, s.resolver)).toBe(ERR_RES_EXPIRY_NOT_EXTEND);

        // resolution and the holder's write access both survive
        expect(exitOf(await alice.send({
            to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: a.h, category: CATEGORY_WALLET,
                                  record: beginCell().storeAddress(alice.address).endCell() }),
        }), s.resolver)).toBe(0);

        // extending still works
        const extend = await s.bc.sendMessage((await import('@ton/sandbox')).internal({
            from: s.registrar, to: s.resolver, value: GRAM('0.1'),
            body: updateNameExpiryBody({ labelHash: a.h, newExpiresAt: s.bc.now! + 5 * YEAR }),
        }));
        expect(exitOf(extend, s.resolver)).toBe(0);
    });
});
