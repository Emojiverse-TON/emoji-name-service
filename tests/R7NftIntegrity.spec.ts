// R7NftIntegrity.spec.ts — round 7, the NFT layer.
//
// Six audit rounds went into the registrar and almost none into the collection
// and the item. This file is the two findings that came out of pointing the same
// adversarial standard at them.
//
// R7-2 (CRITICAL, admin) · `expiresAt == 0` was a PERMANENT reassignment lock.
//
//   The item treats `expiresAt == 0` as the never-expires sentinel, so
//   `isWithinGrace()` returns true for it forever. The reassignment guard read
//
//       assert(isReserved || !isWithinGrace())
//
//   so an item carrying (expiresAt == 0, isReserved == false) failed that assert
//   on EVERY future reassignment — by everyone, permanently. Measured: exit 411
//   on every attempt, from the registrar, from the collection admin, with every
//   flag combination, and still 411 ten years later.
//
//   Two ways in, and the second is worse than the first:
//
//   ATTACK. Wait for a name to lapse past grace, send one collection Mint with
//   (expiresAt 0, isReserved false) naming yourself, and the item is yours
//   forever. The registry still says "available", so the next buyer pays the
//   registrar in full and is recorded as the owner — while the NFT, the object
//   marketplaces actually trade, stays with you. And you can still sell it.
//
//   FOOTGUN. The documented foundation-seeding path is (expiresAt 0,
//   isReserved TRUE), which is correctly recoverable. The permanent-brick state
//   is that same operation with one boolean flipped.
//
//   V7-9 found and fixed the exact mirror of this one handler below, in
//   UpdateExpiry, where the same sentinel made an extend-only guard
//   unconditionally true. The sentinel needed the same treatment here.
//
// R7-3 (HIGH, admin) · `UpdateExpiryReq` had no upper bound.
//
//   The item's UpdateExpiry is extend-only, so whatever the collection forwards
//   is permanent. Unbounded, one message wrote 0xFFFFFFFE — a hair under the
//   permanent sentinel — and produced the same never-reassignable item as R7-2,
//   except not even recognisably permanent to a reader. Now bounded to the
//   registrar's own 10-year horizon, with PERMANENT_EXPIRY as the one exception.
import { describe, it, expect } from 'vitest';
import { internal } from '@ton/sandbox';
import { Address } from '@ton/core';
import { deployStack, GRAM, GRACE, YEAR, exitOf, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';
import { mintBody, transferBody, updateExpiryBody , announceMinterBody } from '../wrappers/EmojiNft';

/** R9-5. Send to the collection AS THE MINTER (the registrar), not as the admin.
 *  `UpdateExpiryReq` now gates the permanent sentinel on minter origin, the way
 *  `Mint` always has — only the registrar, which owns `isPermanent`, may declare
 *  a name perpetual. Two tests below said "the way the registrar does" in a
 *  comment while sending from `s.admin`; this is that comment, implemented. */
async function asMinter(body: any, value = GRAM('0.3')) {
    return s.bc.sendMessage(internal({
        from: s.registrar, to: s.collection, value, body, bounce: true,
    }));
}

const ERR_STILL_VALID = 411;
const ERR_EXPIRY_OUT_OF_RANGE = 408;
/** R17-8: the collection's term ops are minter-only now. */
const ERR_NOT_MINTER = 402;
const PERMANENT_EXPIRY = 0xffffffff;

let s: Stack;

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map((v) => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();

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

const itemOwner = async (h: bigint): Promise<string | null> => {
    const r = await s.bc.runGetMethod(s.itemAddr(h), 'get_nft_data');
    r.stackReader.readBigNumber(); r.stackReader.readBigNumber(); r.stackReader.readAddress();
    const o = r.stackReader.readAddressOpt();
    return o ? o.toString() : null;
};

describe('R7-2  a seized item cannot outlive the name it belongs to', () => {
    it('THE ATTACK: the buyer who pays for the name gets the NFT, not whoever grabbed it', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const attacker = await s.bc.treasury('attacker');
        const victim = await s.bc.treasury('victim');
        const name = '\u{1F680}\u{1F319}';

        const a = await register(name, 1n, alice);
        expect(a.exit).toBe(0);
        s.bc.now! += YEAR + GRACE + 10;
        expect(Number(await num(s.registrar, 'isAvailable', [a.h]))).toBe(-1);

        // one message, using only the collection admin's ordinary Mint capability
        const seize = await s.admin.send({
            to: s.collection, value: GRAM('0.3'),
            body: mintBody({
                nameHash: a.h, owner: attacker.address,
                expiresAt: 0, isReserved: false,
                emojiCount: 2, syncNonce: 9_000_000, individualContent: uriSuffixCell(name),
            }),
        });
        expect(exitOf(seize, s.itemAddr(a.h))).toBe(0);
        expect(await itemOwner(a.h)).toBe(attacker.address.toString());

        // the real buyer registers and pays
        const v = await register(name, 2n, victim);
        expect(v.exit).toBe(0);

        // pre-R7-2 the item stayed with the attacker forever. It must follow the sale.
        expect(await itemOwner(a.h)).toBe(victim.address.toString());
        const regOwner = (await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: a.h } as any]))
            .stackReader.readAddress();
        expect(regOwner.toString()).toBe(victim.address.toString());
    });

    it('the one-boolean ops slip no longer bricks a name', async () => {
        await stack();
        const foundation = await s.bc.treasury('foundation');
        const later = await s.bc.treasury('later');

        for (const [label, reserved] of [['isReserved true (documented)', true],
                                         ['isReserved false (the slip)', false]] as [string, boolean][]) {
            const nm = reserved ? '\u{1F680}' : '\u{1F319}';
            const h = regNameHash(nm);
            await s.admin.send({
                to: s.collection, value: GRAM('0.3'),
                body: mintBody({ nameHash: h, owner: foundation.address, expiresAt: 0, isReserved: reserved,
                                 emojiCount: 1, syncNonce: 1, individualContent: uriSuffixCell(nm) }),
            });
            const again = await s.admin.send({
                to: s.collection, value: GRAM('0.3'),
                body: mintBody({ nameHash: h, owner: later.address, expiresAt: 0, isReserved: reserved,
                                 emojiCount: 1, syncNonce: 2, individualContent: uriSuffixCell(nm) }),
            });
            // both must be recoverable now; the false case used to be exit 411 forever
            expect(exitOf(again, s.itemAddr(h)), label).toBe(0);
            expect(await itemOwner(h), label).toBe(later.address.toString());
        }
    });

    it('a LIVE name is still protected — the fix did not open reassignment generally', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const attacker = await s.bc.treasury('attacker');
        const name = '\u{1F525}\u{1F40D}';
        const a = await register(name, 5n, alice);
        expect(a.exit).toBe(0);

        // inside the term: refused
        const now = await s.admin.send({
            to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash: a.h, owner: attacker.address, expiresAt: 0, isReserved: false,
                             emojiCount: 2, syncNonce: 5, individualContent: uriSuffixCell(name) }),
        });
        expect(exitOf(now, s.itemAddr(a.h))).toBe(ERR_STILL_VALID);
        expect(await itemOwner(a.h)).toBe(alice.address.toString());

        // inside grace: still refused
        s.bc.now! += YEAR + 10;
        const inGrace = await s.admin.send({
            to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash: a.h, owner: attacker.address, expiresAt: 0, isReserved: false,
                             emojiCount: 2, syncNonce: 6, individualContent: uriSuffixCell(name) }),
        });
        expect(exitOf(inGrace, s.itemAddr(a.h))).toBe(ERR_STILL_VALID);
        expect(await itemOwner(a.h)).toBe(alice.address.toString());
    });

    it('a PERMANENT name stays permanently un-reassignable, which is the intended behaviour', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const attacker = await s.bc.treasury('attacker');
        const name = '\u{1F48E}\u{1F31F}';
        const a = await register(name, 7n, alice);
        expect(a.exit).toBe(0);

        // drive the item to the permanent sentinel the way the registrar does —
        // which, since R9-5, means actually AS the registrar. The admin cannot.
        //
        // R23-5: ...and, since this round, that also means carrying the REGISTRY'S
        // nonce. The item now writes `expiresAt` only when `msg.syncNonce ==
        // storage.syncNonce`, because a term is a fact about one ISSUANCE and an
        // extension naming a different one used to re-arm a lapsed item that still
        // held the previous owner. `updateExpiryBody` defaults syncNonce to 0
        // (deliberately conservative, so an ad-hoc adversarial call cannot land on
        // the in-step path), so the call below was silently a no-op on the term and
        // the item never became permanent at all — the sentinel this test is about
        // was never written. Read the nonce from the registrar, exactly as every
        // production path does (`syncNonce: rec.syncNonce`).
        const nonce = Number(await num(s.registrar, 'syncNonceOf', [a.h]));
        const termBefore = Number(await num(s.itemAddr(a.h), 'get_name_record'));

        // R23-5 pin: the SAME message naming a DIFFERENT issuance is accepted and
        // writes nothing. It cannot arm the sentinel — which is the general
        // property: no term write ever lands on an item that is not the issuance
        // the message is about.
        const stale = await asMinter(updateExpiryBody({
            nameHash: a.h, newExpiresAt: PERMANENT_EXPIRY, syncNonce: nonce + 1 }));
        expect(exitOf(stale, s.itemAddr(a.h))).toBe(0);
        expect(Number(await num(s.itemAddr(a.h), 'get_name_record')),
               'a stale-issuance push must not write the term').toBe(termBefore);

        const perm = await asMinter(updateExpiryBody({
            nameHash: a.h, newExpiresAt: PERMANENT_EXPIRY, syncNonce: nonce }));
        expect(exitOf(perm, s.itemAddr(a.h))).toBe(0);
        // the sentinel really is on the item — the precondition of everything below
        expect(Number(await num(s.itemAddr(a.h), 'get_name_record'))).toBe(PERMANENT_EXPIRY);

        s.bc.now! += 20 * YEAR;
        const grab = await s.admin.send({
            to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash: a.h, owner: attacker.address, expiresAt: 0, isReserved: false,
                             emojiCount: 2, syncNonce: 8, individualContent: uriSuffixCell(name) }),
        });
        expect(exitOf(grab, s.itemAddr(a.h))).toBe(ERR_STILL_VALID);
        expect(await itemOwner(a.h)).toBe(alice.address.toString());
    });
});

describe('R7-3  the collection cannot write an expiry the registrar would refuse', () => {
    it('anything past the 10-year horizon is refused, except the permanent sentinel', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const a = await register('\u{1F947}\u{1F308}', 9n, alice);
        expect(a.exit).toBe(0);
        const now = s.bc.now!;

        // R17-8 / R18-C1. R7-3 BOUNDED THE ADMIN'S TERM WRITE; THE ARM ITSELF IS
        // NOW GONE, so the bound lives on the MINTER arm and the admin is refused
        // 402 before the value is inspected. The horizon rules are unchanged —
        // this is the same table, driven through the sender that can still reach
        // them, plus a new row proving the admin cannot reach ANY of them.
        for (const [label, v, want] of [
            ['0xFFFFFFFE — one below the sentinel', 0xfffffffe, ERR_EXPIRY_OUT_OF_RANGE],
            ['now + 50 years', now + 50 * YEAR, ERR_EXPIRY_OUT_OF_RANGE],
            ['now + 11 years', now + 11 * YEAR, ERR_EXPIRY_OUT_OF_RANGE],
            ['now + 10 years (inside the horizon)', now + 10 * YEAR, 0],
        ] as [string, number, number][]) {
            const r = await asMinter(updateExpiryBody({ nameHash: a.h, newExpiresAt: v }));
            expect(exitOf(r, s.collection), `MINTER: ${label}`).toBe(want);
        }

        // R9-5 said the sentinel was not admin-reachable; R17-8 says NOTHING is.
        // The item's UpdateExpiry is EXTEND-ONLY and `PushTerm` answers 414 on the
        // way back, so any admin write was irreversible — which is why the arm was
        // removed rather than bounded harder.
        for (const [label, v] of [
            ['PERMANENT_EXPIRY', PERMANENT_EXPIRY],
            ['now + 11 years (illegal)', now + 11 * YEAR],
            ['now + 10 years (legal for the minter)', now + 10 * YEAR],
            ['now + 1 year (a plain extension)', now + YEAR],
        ] as [string, number][]) {
            const r = await s.admin.send({
                to: s.collection, value: GRAM('0.3'),
                body: updateExpiryBody({ nameHash: a.h, newExpiresAt: v }),
            });
            expect(exitOf(r, s.collection), `ADMIN: ${label} must be 402`).toBe(ERR_NOT_MINTER);
        }

        // ...and the registrar, which owns `isPermanent`, still can.
        const fromReg = await asMinter(
            updateExpiryBody({ nameHash: a.h, newExpiresAt: PERMANENT_EXPIRY }));
        expect(exitOf(fromReg, s.collection), 'PERMANENT_EXPIRY from the MINTER').toBe(0);
    });

    it('the registrar\'s own permanent upgrade still reaches the item', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const single = '\u{1F680}';
        const h = regNameHash(single);
        const content = uriSuffixCell(single);
        // admin-mint a single, then make it permanent through the registrar
        const m = await s.admin.send({
            to: s.registrar, value: GRAM('1'),
            body: (await import('../wrappers/EmojiRegistrarV4')).adminMintBody({
                nameHash: h, emojiCount: 1, numYears: 1, owner: alice.address, name: single, content,
                signature: signAttestationV2(h, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint),
            }),
        });
        expect(exitOf(m, s.registrar)).toBe(0);
        const mp = await alice.send({
            to: s.registrar, value: GRAM('1200'),
            body: (await import('../wrappers/EmojiRegistrarV4')).makePermanentBody(h),
        });
        expect(exitOf(mp, s.registrar)).toBe(0);
        expect(exitOf(mp, s.collection)).toBe(0);           // the bound let the sentinel through
        const rec = await s.bc.runGetMethod(s.itemAddr(h), 'get_name_record');
        expect(Number(rec.stackReader.readBigNumber())).toBe(PERMANENT_EXPIRY);
    });
});

// ---------------------------------------------------------------------------
// R7-10 (HIGH) · the whole divergence CLASS, not another instance of it.
//
// R7-3 and R7-4 bounded what the collection admin can write into the item's
// expiry. That shrank the damage without removing the class: an item pinned to
// now + 10 years still refuses reassignment for ten years, while the registry
// record it mirrors lapses in one. Every re-registration in between takes the
// buyer's money at the registrar and fails to deliver the NFT.
//
// The item was treating its own REPLICA of the term as authoritative over the
// registrar's RECORD — and the replica is writable by a different key. A mint
// that originated at the minter now carries the registrar's own availability
// ruling, and the item defers to it. See the note on EmojiNft.spec.ts test 14
// for what that gives up.
// ---------------------------------------------------------------------------
describe('R7-10  a pinned item cannot outlast the registry record it mirrors', () => {
    it('a maximum-horizon pin no longer divorces the NFT from the name', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const buyer = await s.bc.treasury('buyer');
        const name = '\u{1F984}\u{1F409}';

        const a = await register(name, 21n, alice);
        expect(a.exit).toBe(0);

        // R17-8 / R18-C1. THE ADMIN PIN THIS TEST WAS BUILT AROUND IS THE HARM,
        // AND IT IS NOW REFUSED AT THE DOOR.
        //
        // R7-10 answered "an admin pinned the item ten years forward, the registry
        // lapsed in one, and every later buyer paid for a name with no NFT" by
        // making the item defer to the registrar's availability ruling. R17-8
        // removed the admin's ability to write the term at all — so the FIRST
        // assertion here is now the refusal, and R7-10's own defence is then
        // re-proved against the pin that IS still reachable: a legitimate
        // maximum-horizon term written by the minter.
        const adminPin = await s.admin.send({
            to: s.collection, value: GRAM('0.3'),
            body: updateExpiryBody({ nameHash: a.h, newExpiresAt: s.bc.now! + 10 * YEAR }),
        });
        expect(exitOf(adminPin, s.collection), 'the admin may no longer pin a term').toBe(ERR_NOT_MINTER);

        // the same pin from the MINTER — still legal, still the worst case R7-10
        // was written against
        const pin = await asMinter(
            updateExpiryBody({ nameHash: a.h, newExpiresAt: s.bc.now! + 10 * YEAR }));
        expect(exitOf(pin, s.collection)).toBe(0);

        // the registry record lapses on its real one-year term
        s.bc.now! += YEAR + GRACE + 10;
        expect(Number(await num(s.registrar, 'isAvailable', [a.h]))).toBe(-1);

        // a buyer registers and pays. Pre-R7-10 the item threw 411 here and the
        // buyer got a registry record with no NFT, for the next nine years.
        const b = await register(name, 22n, buyer);
        expect(b.exit).toBe(0);
        expect(await itemOwner(a.h)).toBe(buyer.address.toString());

        const regOwner = (await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: a.h } as any]))
            .stackReader.readAddress();
        expect(regOwner.toString()).toBe(buyer.address.toString());
    });

    it('the admin still cannot reassign a live name — authority is the minter\'s alone', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const mallory = await s.bc.treasury('mallory');
        const name = '\u{1F308}\u{2728}';
        const a = await register(name, 23n, alice);
        expect(a.exit).toBe(0);

        const grab = await s.admin.send({
            to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash: a.h, owner: mallory.address, expiresAt: s.bc.now! + YEAR,
                             isReserved: false, emojiCount: 2, syncNonce: 99,
                             individualContent: uriSuffixCell(name) }),
        });
        expect(exitOf(grab, s.itemAddr(a.h))).toBe(ERR_STILL_VALID);
        expect(await itemOwner(a.h)).toBe(alice.address.toString());
    });
});
