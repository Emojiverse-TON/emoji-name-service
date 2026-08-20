import { announceMinterBody } from '../wrappers/EmojiNft';
// R7ZeroCoverage.spec.ts — R7-20. The handlers and getters a coverage sweep
// found with literally nothing pointed at them.
//
// A handler with no test is not necessarily broken. It is, however, a place
// where a missing authorization check would produce a completely green suite —
// and that is the specific failure this file is designed to make impossible.
// Each block below names what would have to go wrong for the test to be the only
// thing standing in the way.
//
// Three categories:
//
//   1. UNREACHABLE-BY-DESIGN code (`DeleteName`). No contract emits it today. It
//      is a spare part for a future registrar, and it is one line away from
//      being a way to erase a name. Characterised, not deleted: in a contract
//      with no SETCODE, unreachable-and-tested is a documented capability while
//      unreachable-and-untested is a liability.
//   2. ADMIN OPS whose only test drives them as the admin, so the authorization
//      line has never been exercised (`RemovePartner`, `RemoveReferrerRate`).
//      Every sibling op in the codebase has an explicit 401 case; these two
//      would pass the suite with the guard deleted.
//   3. GETTERS nothing reads (`version`, `registrar` on the resolver). Integrators
//      read them, so they are part of the interface whether the tests use them
//      or not — and `registrar()` must agree with `handover()`, which is the
//      only thing any test consults.
import { describe, it, expect } from 'vitest';
import { Address, beginCell } from '@ton/core';
import { deployStack, GRAM, exitOf, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody, setPartnerBody, removePartnerBody,
    setReferrerRateBody, removeReferrerRateBody,
} from '../wrappers/EmojiRegistrarV4';
import {
    deleteNameBody, setResolverRegistrarBody, resolverLockHandoverBody,
} from '../wrappers/EmojiResolverV2';

const ERR_NOT_ADMIN = 401;
const ERR_NOT_REGISTRAR = 402;
const ERR_PARTNER_NOT_FOUND = 446;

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

async function buy(who: any, name: string, salt: bigint) {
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

/** These two getters take an `address`, so the argument is a SLICE. Passing an
 *  int hash gives exit 7 (type check) — which is how the coverage sweep noticed
 *  nothing had ever called them from a fresh file. */
const bpsOf = async (m: 'partnerBpsOf' | 'referrerRate', who: Address) =>
    Number((await s.bc.runGetMethod(s.registrar, m,
        [{ type: 'slice', cell: beginCell().storeAddress(who).endCell() } as any]))
        .stackReader.readBigNumber());

const resolverOwner = async (h: bigint) => {
    const r = await s.bc.runGetMethod(s.resolver, 'name_owner', [{ type: 'int', value: h } as any]);
    const o = r.stackReader.readAddressOpt();
    return o ? o.toString() : null;
};

describe('R7-20 · DeleteName: reachable only from the registrar slot, by anyone else never', () => {
    it('a stranger cannot erase a name from the resolver', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const mallory = await s.bc.treasury('mallory');
        const a = await buy(alice, '\u{1F680}\u{1F319}', 1n);
        expect(await resolverOwner(a.h)).toBe(alice.address.toString());

        for (const who of [mallory, alice, s.admin]) {
            expect(exitOf(await who.send({
                to: s.resolver, value: GRAM('0.2'), body: deleteNameBody(a.h),
            }), s.resolver), 'only the registrar slot may erase a binding').toBe(ERR_NOT_REGISTRAR);
        }
        expect(await resolverOwner(a.h)).toBe(alice.address.toString());
    });

    it('from the registrar slot it does erase — so the spare part works if it is ever wired', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const a = await buy(alice, '\u{1F525}\u{1F40D}', 2n);
        expect(await resolverOwner(a.h)).toBe(alice.address.toString());

        // Point the resolver's registrar slot at a wallet we can send from. This
        // is exactly the capability `SetRegistrar` grants, which is why that op
        // is now timelocked (R7-11) — whoever holds this slot can erase or
        // rebind anything.
        const futureRegistrar = await s.bc.treasury('futureRegistrar');
        await s.admin.send({
            to: s.resolver, value: GRAM('0.2'), body: setResolverRegistrarBody(futureRegistrar.address),
        });
        expect((await s.bc.runGetMethod(s.resolver, 'registrar')).stackReader.readAddress().toString())
            .toBe(futureRegistrar.address.toString());

        expect(exitOf(await futureRegistrar.send({
            to: s.resolver, value: GRAM('0.2'), body: deleteNameBody(a.h),
        }), s.resolver)).toBe(0);

        // gone from the resolver — and the registry is untouched, which is the
        // asymmetry an operator has to understand before ever using this
        expect(await resolverOwner(a.h)).toBeNull();
        expect(Number(await num(s.registrar, 'isRegistered', [a.h]))).toBe(-1);
        expect((await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: a.h } as any]))
            .stackReader.readAddress().toString()).toBe(alice.address.toString());
    });

    it('deleting a name that was never there is a harmless no-op', async () => {
        await stack();
        const futureRegistrar = await s.bc.treasury('futureRegistrar');
        await s.admin.send({
            to: s.resolver, value: GRAM('0.2'), body: setResolverRegistrarBody(futureRegistrar.address),
        });
        expect(exitOf(await futureRegistrar.send({
            to: s.resolver, value: GRAM('0.2'), body: deleteNameBody(regNameHash('\u{1F984}\u{1F409}')),
        }), s.resolver)).toBe(0);
    });
});

describe('R7-20 · the two admin ops whose authorization line was never tested', () => {
    it('RemovePartner refuses a non-admin, and refuses a partner that is not there', async () => {
        await stack();
        const partner = await s.bc.treasury('partner');
        const mallory = await s.bc.treasury('mallory');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(partner.address, 500) });
        expect(await bpsOf('partnerBpsOf', partner.address)).toBe(500);

        // THE ASSERTION THAT DID NOT EXIST: without it, deleting the admin check
        // in this handler leaves the whole suite green while letting anyone strip
        // a partner of their revenue share.
        expect(exitOf(await mallory.send({
            to: s.registrar, value: GRAM('0.2'), body: removePartnerBody(partner.address),
        }), s.registrar)).toBe(ERR_NOT_ADMIN);
        expect(exitOf(await partner.send({
            to: s.registrar, value: GRAM('0.2'), body: removePartnerBody(partner.address),
        }), s.registrar)).toBe(ERR_NOT_ADMIN);   // not even the partner themselves
        expect(await bpsOf('partnerBpsOf', partner.address)).toBe(500);

        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.2'), body: removePartnerBody(partner.address),
        }), s.registrar)).toBe(0);
        expect(await bpsOf('partnerBpsOf', partner.address)).toBe(0);

        // removing it twice is an explicit error, not a silent success
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.2'), body: removePartnerBody(partner.address),
        }), s.registrar)).toBe(ERR_PARTNER_NOT_FOUND);
    });

    it('RemoveReferrerRate refuses a non-admin, and falls back to the public rate', async () => {
        await stack();
        const kol = await s.bc.treasury('kol');
        const mallory = await s.bc.treasury('mallory');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setReferrerRateBody(kol.address, 2500) });
        expect(await bpsOf('referrerRate', kol.address)).toBe(2500);

        expect(exitOf(await mallory.send({
            to: s.registrar, value: GRAM('0.2'), body: removeReferrerRateBody(kol.address),
        }), s.registrar)).toBe(ERR_NOT_ADMIN);
        expect(exitOf(await kol.send({
            to: s.registrar, value: GRAM('0.2'), body: removeReferrerRateBody(kol.address),
        }), s.registrar)).toBe(ERR_NOT_ADMIN);
        expect(await bpsOf('referrerRate', kol.address)).toBe(2500);

        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.2'), body: removeReferrerRateBody(kol.address),
        }), s.registrar)).toBe(0);
        // back to the public rate, not to zero — the override is removed, not
        // replaced with a ban
        expect(await bpsOf('referrerRate', kol.address))
            .toBe(Number(await num(s.registrar, 'referralBps')));
    });
});

describe('R7-20 · the getters integrators read and the suite never did', () => {
    it('every contract reports a version, and they are stable across a read', async () => {
        await stack();
        for (const [label, addr] of [['collection', s.collection], ['resolver', s.resolver],
                                     ['registrar', s.registrar]] as [string, Address][]) {
            const v = Number(await num(addr, 'version'));
            expect(v, `${label} version must be a positive integer`).toBeGreaterThan(0);
            expect(Number(await num(addr, 'version')), `${label} version is not stable`).toBe(v);
        }
    });

    it('the resolver\'s registrar() agrees with handover(), before and after a rotation', async () => {
        // Two getters expose the same slot. Every handover test reads only
        // handover(), and an indexer would read only registrar() — so nothing
        // had ever checked they describe the same contract.
        await stack();
        const readBoth = async () => {
            const direct = (await s.bc.runGetMethod(s.resolver, 'registrar')).stackReader.readAddress();
            const h = await s.bc.runGetMethod(s.resolver, 'handover');
            const rd = h.stackReader;
            rd.readAddress(); rd.readAddressOpt(); rd.readNumber();
            const viaHandover = rd.readAddress();
            return { direct: direct.toString(), viaHandover: viaHandover.toString() };
        };

        let both = await readBoth();
        expect(both.direct).toBe(both.viaHandover);
        expect(both.direct).toBe(s.registrar.toString());

        const next = await s.bc.treasury('nextRegistrar');
        await s.admin.send({ to: s.resolver, value: GRAM('0.2'), body: setResolverRegistrarBody(next.address) });
        both = await readBoth();
        expect(both.direct).toBe(both.viaHandover);
        expect(both.direct).toBe(next.address.toString());

        // and once handover is locked, a staged change must NOT move either
        // reading until it is applied
        await s.admin.send({ to: s.resolver, value: GRAM('0.2'), body: resolverLockHandoverBody() });
        const later = await s.bc.treasury('laterRegistrar');
        await s.admin.send({ to: s.resolver, value: GRAM('0.2'), body: setResolverRegistrarBody(later.address) });
        both = await readBoth();
        expect(both.direct).toBe(both.viaHandover);
        expect(both.direct, 'a staged registrar must not be visible as the live one')
            .toBe(next.address.toString());
    });
});
