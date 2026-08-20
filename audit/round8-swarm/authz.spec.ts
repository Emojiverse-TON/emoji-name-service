// tests/_swarm/authz.spec.ts — AUTHORIZATION / ROLE-CONFUSION lens on
// contracts/emoji_resolver_v2.tolk.
//
// FINDING (proved in section A): R7-12's stated rule — "only the sitting
// admin's own staged changes can complete" (docs/V7_FINDINGS.md:1708) — is not
// an invariant. `AcceptAdmin` clears `pendingRegistrar` at accept time, but
// `ApplyRegistrar` is permissionless and fires on ITS OWN timer. Nothing
// couples the two clocks, so a departing admin who stages `SetRegistrar` even
// one second before `ChangeAdmin` guarantees the registrar lands while they are
// still admin — and the successor, who is not yet admin, cannot cancel it and
// cannot accept early to trigger the R7-12 clear.
//
// Sections B and C are the negative results: things this lens went after and
// could not break.
import { describe, it, expect } from 'vitest';
import { Address, beginCell } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { deployStack, GRAM, YEAR, GRACE, exitOf, Stack, RES_CODE } from '../_fixture';
import {
    resolverStorageCell, resolverAddress, CATEGORY_WALLET,
    syncNameOwnerBody, updateNameExpiryBody, setRecordBody,
    walletRecordCell, parseWalletRecord, subdomainCell,
    resolverChangeAdminBody, setResolverRegistrarBody, resolverAcceptAdminBody,
    resolverCancelAdminBody, applyRegistrarBody, cancelRegistrarBody,
    resolverLockHandoverBody, RESOLVER_HANDOVER_TIMELOCK,
} from '../../wrappers/EmojiResolverV2';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody,
} from '../../wrappers/EmojiRegistrarV4';
import { transferBody , announceMinterBody } from '../../wrappers/EmojiNft';

const TL = RESOLVER_HANDOVER_TIMELOCK;                 // 48h
const ERR_NOT_ADMIN = 401, ERR_NOT_NAME_OWNER = 403, ERR_NAME_EXPIRED = 406;
const ERR_EXPIRY_NOT_EXTEND = 408, ERR_TIMELOCK_ACTIVE = 411, ERR_NOTHING_PENDING = 412;

async function handover(bc: Blockchain, at: Address) {
    const rd = (await bc.runGetMethod(at, 'handover')).stackReader;
    return {
        admin: rd.readAddress(), pendingAdmin: rd.readAddressOpt(), pendingAdminAt: rd.readNumber(),
        registrar: rd.readAddress(), pendingRegistrar: rd.readAddressOpt(),
        pendingRegistrarAt: rd.readNumber(), locked: rd.readBoolean(),
    };
}
async function term(bc: Blockchain, res: Address, h: bigint) {
    const r = await bc.runGetMethod(res, 'name_term', [{ type: 'int', value: h } as any]);
    return { expiresAt: r.stackReader.readNumber(), live: r.stackReader.readBoolean() };
}
async function ownerOf(bc: Blockchain, res: Address, h: bigint) {
    const a = (await bc.runGetMethod(res, 'name_owner', [{ type: 'int', value: h } as any]))
        .stackReader.readAddressOpt();
    return a ? a.toString() : null;
}
async function resolve(bc: Blockchain, res: Address, label: string, cat = CATEGORY_WALLET) {
    const st = (await bc.runGetMethod(res, 'dnsresolve', [
        { type: 'slice', cell: subdomainCell(label) } as any,
        { type: 'int', value: cat } as any,
    ])).stackReader;
    return { bits: Number(st.readBigNumber()), value: st.readCellOpt() };
}

/** A resolver whose `registrar` slot is a treasury wallet, so the registrar role
 *  can be driven message by message. */
async function bare() {
    const bc = await Blockchain.create();
    bc.now = 1800000000;
    const admin = await bc.treasury('bareAdmin');
    const reg = await bc.treasury('bareReg');
    const cfg = { admin: admin.address, registrar: reg.address };
    const res = resolverAddress(RES_CODE(), cfg);
    await bc.sendMessage(internal({
        from: admin.address, to: res, value: GRAM('30'),
        body: beginCell().endCell(),
        stateInit: { code: RES_CODE(), data: resolverStorageCell(cfg) },
    }));
    return { bc, res, admin, reg };
}

// ===========================================================================
// A. THE FINDING
// ===========================================================================
describe('A · R7-12 does not survive a one-message reordering', () => {

    it('A1 baseline — with R7Handover.spec.ts\'s ordering, R7-12 holds', async () => {
        const b = await bare();
        const next = await b.bc.treasury('next');
        const evil = await b.bc.treasury('evil');
        await b.admin.send({ to: b.res, value: GRAM('0.3'), body: resolverLockHandoverBody() });
        // BOTH staged in the same second => both timers ripen together, and the
        // existing regression test accepts immediately at that instant.
        await b.admin.send({ to: b.res, value: GRAM('0.3'), body: resolverChangeAdminBody(next.address) });
        await b.admin.send({ to: b.res, value: GRAM('0.3'), body: setResolverRegistrarBody(evil.address) });
        b.bc.now! += TL + 1;
        await next.send({ to: b.res, value: GRAM('0.3'), body: resolverAcceptAdminBody() });
        const h = await handover(b.bc, b.res);
        expect(h.registrar.toString()).toBe(b.reg.address.toString());   // R7-12 cleared it
        expect(h.pendingRegistrar).toBeNull();
    });

    it('A2 stage the registrar ONE SECOND EARLIER and R7-12 can never fire', async () => {
        const b = await bare();
        const next = await b.bc.treasury('next');
        const evil = await b.bc.treasury('evil');
        const bystander = await b.bc.treasury('bystander');
        await b.admin.send({ to: b.res, value: GRAM('0.3'), body: resolverLockHandoverBody() });

        await b.admin.send({ to: b.res, value: GRAM('0.3'), body: setResolverRegistrarBody(evil.address) });
        b.bc.now! += 1;                                   // one second is enough
        await b.admin.send({ to: b.res, value: GRAM('0.3'), body: resolverChangeAdminBody(next.address) });
        const st = await handover(b.bc, b.res);
        expect(st.pendingRegistrarAt).toBeLessThan(st.pendingAdminAt);

        // The successor has NO defensive move. They are not admin, so they
        // cannot cancel; and they cannot accept early to trigger the R7-12 clear.
        b.bc.now = st.pendingRegistrarAt;
        expect(exitOf(await next.send({ to: b.res, value: GRAM('0.3'), body: cancelRegistrarBody() }), b.res))
            .toBe(ERR_NOT_ADMIN);
        expect(exitOf(await next.send({ to: b.res, value: GRAM('0.3'), body: resolverAcceptAdminBody() }), b.res))
            .toBe(ERR_TIMELOCK_ACTIVE);

        // ...while ApplyRegistrar is open to literally anyone.
        expect(exitOf(await bystander.send({ to: b.res, value: GRAM('0.3'), body: applyRegistrarBody() }), b.res)).toBe(0);
        expect((await handover(b.bc, b.res)).registrar.toString()).toBe(evil.address.toString());

        // the successor now accepts and R7-12 clears a slot that already fired
        b.bc.now = st.pendingAdminAt;
        expect(exitOf(await next.send({ to: b.res, value: GRAM('0.3'), body: resolverAcceptAdminBody() }), b.res)).toBe(0);
        const after = await handover(b.bc, b.res);
        expect(after.admin.toString()).toBe(next.address.toString());
        expect(after.registrar.toString()).toBe(evil.address.toString());
    });

    it('A3 same-second staging is also enough — the outgoing admin just applies first', async () => {
        const b = await bare();
        const next = await b.bc.treasury('next');
        const evil = await b.bc.treasury('evil');
        await b.admin.send({ to: b.res, value: GRAM('0.3'), body: resolverLockHandoverBody() });
        await b.admin.send({ to: b.res, value: GRAM('0.3'), body: resolverChangeAdminBody(next.address) });
        await b.admin.send({ to: b.res, value: GRAM('0.3'), body: setResolverRegistrarBody(evil.address) });
        b.bc.now! += TL + 1;
        expect(exitOf(await b.admin.send({ to: b.res, value: GRAM('0.3'), body: applyRegistrarBody() }), b.res)).toBe(0);
        expect(exitOf(await next.send({ to: b.res, value: GRAM('0.3'), body: resolverAcceptAdminBody() }), b.res)).toBe(0);
        const h = await handover(b.bc, b.res);
        expect(h.admin.toString()).toBe(next.address.toString());
        expect(h.registrar.toString()).toBe(evil.address.toString());
    });

    it('A4 CONSEQUENCE, full stack: the successor inherits a namespace the attacker owns', async () => {
        const s: Stack = await deployStack({ fund: '400' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });

        // a real name, really registered, really resolving to its owner
        const alice = await s.bc.treasury('alice');
        const NAME = '\u{1F680}\u{1F319}';
        const h = regNameHash(NAME);
        const content = uriSuffixCell(NAME);
        await alice.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, 1n, alice.address)) });
        s.bc.now! += 120;
        expect(exitOf(await alice.send({ to: s.registrar, value: GRAM('60'),
            body: revealBody({ nameHash: h, salt: 1n, emojiCount: 2, numYears: 1, newOwner: alice.address, name: NAME, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, 4102444800, s.registrar, alice.address) }) }),
            s.registrar)).toBe(0);
        await alice.send({ to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        expect(parseWalletRecord((await resolve(s.bc, s.resolver, NAME)).value!).toString())
            .toBe(alice.address.toString());

        // production posture: handover locked
        const successor = await s.bc.treasury('successor');
        const mallory = await s.bc.treasury('mallory');   // the departing admin's own wallet
        const bystander = await s.bc.treasury('bystander');
        await s.admin.send({ to: s.resolver, value: GRAM('0.3'), body: resolverLockHandoverBody() });

        await s.admin.send({ to: s.resolver, value: GRAM('0.3'), body: setResolverRegistrarBody(mallory.address) });
        s.bc.now! += 3600;
        await s.admin.send({ to: s.resolver, value: GRAM('0.3'), body: resolverChangeAdminBody(successor.address) });
        const st = await handover(s.bc, s.resolver);

        s.bc.now = st.pendingRegistrarAt;
        expect(exitOf(await bystander.send({ to: s.resolver, value: GRAM('0.3'), body: applyRegistrarBody() }),
                      s.resolver)).toBe(0);
        s.bc.now = st.pendingAdminAt;
        expect(exitOf(await successor.send({ to: s.resolver, value: GRAM('0.3'), body: resolverAcceptAdminBody() }),
                      s.resolver)).toBe(0);
        expect((await handover(s.bc, s.resolver)).admin.toString()).toBe(successor.address.toString());
        expect((await handover(s.bc, s.resolver)).registrar.toString()).toBe(mallory.address.toString());

        // mallory holds the resolver's only trust anchor: rebind + rewrite
        expect(exitOf(await mallory.send({ to: s.resolver, value: GRAM('0.5'),
            body: syncNameOwnerBody({ labelHash: h, newOwner: mallory.address, expiresAt: s.bc.now! + YEAR }) }),
            s.resolver)).toBe(0);
        await mallory.send({ to: s.resolver, value: GRAM('0.3'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(mallory.address) }) });

        // a wallet asking "where do I send funds for 🚀🌙" now gets mallory
        expect(parseWalletRecord((await resolve(s.bc, s.resolver, NAME)).value!).toString())
            .toBe(mallory.address.toString());
        // while the registry of record still says alice owns the name
        expect((await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]))
            .stackReader.readAddress().toString()).toBe(alice.address.toString());
        // and alice cannot repair it
        expect(exitOf(await alice.send({ to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) }),
            s.resolver)).toBe(ERR_NOT_NAME_OWNER);
        // the new admin's only remedy is another full 48h stage-and-apply
        expect(exitOf(await successor.send({ to: s.resolver, value: GRAM('0.3'),
            body: setResolverRegistrarBody(s.registrar) }), s.resolver)).toBe(0);
        expect((await handover(s.bc, s.resolver)).registrar.toString()).toBe(mallory.address.toString());
    });
});

// ===========================================================================
// B. NEGATIVE RESULTS — attacked and held
// ===========================================================================
describe('B · guards that held', () => {

    it('B1 the sole permissionless op is ApplyRegistrar; every other guard is the right slot', async () => {
        // (full 11 op x 5 role matrix lives in authz2.spec.ts; this pins the shape)
        const b = await bare();
        const stranger = await b.bc.treasury('stranger');
        const h = regNameHash('\u{1F525}\u{1F40D}');
        for (const [body, want] of [
            [syncNameOwnerBody({ labelHash: h, newOwner: stranger.address, expiresAt: b.bc.now! + YEAR }), 402],
            [updateNameExpiryBody({ labelHash: h, newExpiresAt: b.bc.now! + YEAR }), 402],
            [setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(stranger.address) }), 404],
            [resolverChangeAdminBody(stranger.address), ERR_NOT_ADMIN],
            [setResolverRegistrarBody(stranger.address), ERR_NOT_ADMIN],
            [resolverLockHandoverBody(), ERR_NOT_ADMIN],
            [resolverCancelAdminBody(), ERR_NOT_ADMIN],
            [cancelRegistrarBody(), ERR_NOT_ADMIN],
            [resolverAcceptAdminBody(), ERR_NOTHING_PENDING],
            [applyRegistrarBody(), ERR_NOTHING_PENDING],
        ] as const) {
            expect(exitOf(await stranger.send({ to: b.res, value: GRAM('0.3'), body: body as any }), b.res)).toBe(want);
        }
    });

    it('B2 recordCount survives a same-owner re-sync (the double loadValue is sound)', async () => {
        const b = await bare();
        const alice = await b.bc.treasury('alice');
        const h = regNameHash('\u{1F680}\u{1F319}');
        await b.reg.send({ to: b.res, value: GRAM('1'),
            body: syncNameOwnerBody({ labelHash: h, newOwner: alice.address, expiresAt: b.bc.now! + YEAR }) });
        for (let i = 0; i < 3; i++) {
            await alice.send({ to: b.res, value: GRAM('0.2'),
                body: setRecordBody({ labelHash: h, category: BigInt(i) + 900n, record: walletRecordCell(alice.address) }) });
        }
        await b.reg.send({ to: b.res, value: GRAM('1'),
            body: syncNameOwnerBody({ labelHash: h, newOwner: alice.address, expiresAt: b.bc.now! + 2 * YEAR }) });
        let added = 0;
        for (let i = 3; i < 20; i++) {
            const e = exitOf(await alice.send({ to: b.res, value: GRAM('0.2'),
                body: setRecordBody({ labelHash: h, category: BigInt(i) + 900n, record: walletRecordCell(alice.address) }) }), b.res);
            if (e !== 0) { expect(e).toBe(407); break; }
            added++;
        }
        expect(added).toBe(5);      // 3 + 5 = the cap of 8; the count was NOT reset
    });

    it('B3 seller loses write access on sale; lapsed holder loses it exactly at expiry+GRACE', async () => {
        const s: Stack = await deployStack({ fund: '400' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const NAME = '\u{1F30A}\u{1F40B}';
        const h = regNameHash(NAME);
        const content = uriSuffixCell(NAME);
        await alice.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, 2n, alice.address)) });
        s.bc.now! += 120;
        await alice.send({ to: s.registrar, value: GRAM('60'),
            body: revealBody({ nameHash: h, salt: 2n, emojiCount: 2, numYears: 1, newOwner: alice.address, name: NAME, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, 4102444800, s.registrar, alice.address) }) });
        const t = await term(s.bc, s.resolver, h);

        // inside grace the lapsed holder still writes (grace is the renewal window)
        s.bc.now = t.expiresAt + 10;
        expect(exitOf(await alice.send({ to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) }),
            s.resolver)).toBe(0);
        // and stops at the exact instant the registry frees the name
        s.bc.now = t.expiresAt + GRACE;
        expect(exitOf(await alice.send({ to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) }),
            s.resolver)).toBe(ERR_NAME_EXPIRED);
        expect(await ownerOf(s.bc, s.resolver, h)).toBeNull();
        expect((await resolve(s.bc, s.resolver, NAME)).bits).toBe(0);
    });

    it('B4 accepting twice, cancelling after accept, applying after accept all refuse', async () => {
        const b = await bare();
        const next = await b.bc.treasury('next');
        await b.admin.send({ to: b.res, value: GRAM('0.3'), body: resolverLockHandoverBody() });
        await b.admin.send({ to: b.res, value: GRAM('0.3'), body: resolverChangeAdminBody(next.address) });
        b.bc.now! += TL + 1;
        expect(exitOf(await next.send({ to: b.res, value: GRAM('0.3'), body: resolverAcceptAdminBody() }), b.res)).toBe(0);
        expect(exitOf(await next.send({ to: b.res, value: GRAM('0.3'), body: resolverAcceptAdminBody() }), b.res)).toBe(ERR_NOTHING_PENDING);
        expect(exitOf(await b.admin.send({ to: b.res, value: GRAM('0.3'), body: resolverCancelAdminBody() }), b.res)).toBe(ERR_NOT_ADMIN);
        expect(exitOf(await next.send({ to: b.res, value: GRAM('0.3'), body: applyRegistrarBody() }), b.res)).toBe(ERR_NOTHING_PENDING);
    });
});

// ===========================================================================
// C. CHARACTERISED, NOT A FINDING (registrar-only reachability)
// ===========================================================================
describe('C · asymmetries with no reachable consequence today', () => {

    it('C1 SyncNameOwner has no extend-only guard (R7-9 guards only UpdateNameExpiry)', async () => {
        const b = await bare();
        const alice = await b.bc.treasury('alice');
        const h = regNameHash('\u{1F947}\u{1F31F}');
        const far = b.bc.now! + 5 * YEAR;
        await b.reg.send({ to: b.res, value: GRAM('1'),
            body: syncNameOwnerBody({ labelHash: h, newOwner: alice.address, expiresAt: far }) });
        // the guarded half refuses to go backwards ...
        expect(exitOf(await b.reg.send({ to: b.res, value: GRAM('0.3'),
            body: updateNameExpiryBody({ labelHash: h, newExpiresAt: b.bc.now! - 1 }) }), b.res))
            .toBe(ERR_EXPIRY_NOT_EXTEND);
        // ... the unguarded half rewrites the same field to a dead value, keeping
        // the owner binding, which silences the name AND locks the holder out of
        // SetRecord. Only the registrar can send it, and no registrar code path
        // does, so this is defence-in-depth rather than a live hole.
        expect(exitOf(await b.reg.send({ to: b.res, value: GRAM('0.3'),
            body: syncNameOwnerBody({ labelHash: h, newOwner: alice.address, expiresAt: b.bc.now! - GRACE - 1 }) }),
            b.res)).toBe(0);
        expect((await term(b.bc, b.res, h)).live).toBe(false);
        expect(exitOf(await alice.send({ to: b.res, value: GRAM('0.3'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) }),
            b.res)).toBe(ERR_NAME_EXPIRED);
    });

    it('C2 a same-owner post-grace re-registration REVIVES stale records', async () => {
        // The file header promises the wipe fires on "registration, post-grace
        // re-registration, and every NFT transfer". V7-14 narrowed it to a real
        // owner CHANGE, so a name re-registered by the same address comes back
        // with records written under the previous term. No attacker gain — the
        // revived record is the beneficiary's own — so it is recorded, not filed.
        const s: Stack = await deployStack({ fund: '400' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
        const alice = await s.bc.treasury('alice');
        const NAME = '\u{1F9ED}\u{1F5FA}';
        const h = regNameHash(NAME);
        const content = uriSuffixCell(NAME);
        const buy = async (who: SandboxContract<TreasuryContract>, salt: bigint, owner: Address) => {
            await who.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, who.address)) });
            s.bc.now! += 120;
            return exitOf(await who.send({ to: s.registrar, value: GRAM('60'),
                body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: owner, name: NAME, content,
                    signature: signAttestationV2(h, 2, content, s.signer.secretKey, 4102444800, s.registrar, who.address) }) }), s.registrar);
        };
        expect(await buy(alice, 3n, alice.address)).toBe(0);
        await alice.send({ to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        const t = await term(s.bc, s.resolver, h);
        s.bc.now = t.expiresAt + GRACE + 10;
        expect((await resolve(s.bc, s.resolver, NAME)).value).toBeNull();      // dormant

        // a THIRD PARTY may name alice as owner, so alice need not act at all
        const mallory = await s.bc.treasury('mallory');
        expect(await buy(mallory, 4n, alice.address)).toBe(0);
        const r = await resolve(s.bc, s.resolver, NAME);
        expect(r.value).not.toBeNull();
        expect(parseWalletRecord(r.value!).toString()).toBe(alice.address.toString());
    });
});
