import { announceMinterBody } from '../../wrappers/EmojiNft';
// tests/_swarm/authz2.spec.ts — round 2: the full sender x op authorization
// matrix for emoji_resolver_v2, plus the end-to-end consequence chain for the
// R7-12 bypass found in round 1.
import { describe, it, expect } from 'vitest';
import { Address, beginCell } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { deployStack, GRAM, YEAR, GRACE, exitOf, Stack, RES_CODE } from '../_fixture';
import {
    resolverStorageCell, resolverAddress, CATEGORY_WALLET,
    syncNameOwnerBody, updateNameExpiryBody, deleteNameBody, setRecordBody,
    walletRecordCell, parseWalletRecord, subdomainCell,
    resolverChangeAdminBody, setResolverRegistrarBody, resolverAcceptAdminBody,
    resolverCancelAdminBody, applyRegistrarBody, cancelRegistrarBody,
    resolverLockHandoverBody, RESOLVER_HANDOVER_TIMELOCK,
} from '../../wrappers/EmojiResolverV2';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody,
} from '../../wrappers/EmojiRegistrarV4';

const TL = RESOLVER_HANDOVER_TIMELOCK;
const H = (s: string) => regNameHash(s);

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
    const r = await bc.runGetMethod(res, 'name_owner', [{ type: 'int', value: h } as any]);
    const a = r.stackReader.readAddressOpt();
    return a ? a.toString() : null;
}
async function resolve(bc: Blockchain, res: Address, label: string, cat = CATEGORY_WALLET) {
    const r = await bc.runGetMethod(res, 'dnsresolve', [
        { type: 'slice', cell: subdomainCell(label) } as any,
        { type: 'int', value: cat } as any,
    ]);
    const st = r.stackReader;
    return { bits: Number(st.readBigNumber()), value: st.readCellOpt() };
}

// ---------------------------------------------------------------- the matrix
describe('D · sender x op authorization matrix', () => {
    for (const locked of [false, true]) {
        it(`D-${locked ? 'locked' : 'bootstrap'} · every op, every role`, async () => {
            const bc = await Blockchain.create();
            bc.now = 1800000000;
            const admin = await bc.treasury('admin');
            const reg = await bc.treasury('reg');
            const nameOwner = await bc.treasury('nameOwner');
            const stranger = await bc.treasury('stranger');
            const nominee = await bc.treasury('nominee');
            const cfg = { admin: admin.address, registrar: reg.address };
            const res = resolverAddress(RES_CODE(), cfg);
            await bc.sendMessage(internal({
                from: admin.address, to: res, value: GRAM('50'),
                body: beginCell().endCell(),
                stateInit: { code: RES_CODE(), data: resolverStorageCell(cfg) },
            }));
            if (locked) await admin.send({ to: res, value: GRAM('0.3'), body: resolverLockHandoverBody() });

            // seed one name so SetRecord has a target, and stage both slots so
            // Accept/Apply/Cancel have something to bite on
            const h = H('\u{1F680}\u{1F319}');
            await reg.send({ to: res, value: GRAM('1'),
                body: syncNameOwnerBody({ labelHash: h, newOwner: nameOwner.address, expiresAt: bc.now! + YEAR }) });
            if (locked) {
                await admin.send({ to: res, value: GRAM('0.3'), body: resolverChangeAdminBody(nominee.address) });
                await admin.send({ to: res, value: GRAM('0.3'), body: setResolverRegistrarBody(stranger.address) });
                bc.now! += TL + 1;
            }

            const senders: [string, SandboxContract<TreasuryContract>][] = [
                ['admin', admin], ['registrar', reg], ['nameOwner', nameOwner],
                ['stranger', stranger], ['nominee', nominee],
            ];
            const ops: [string, () => any][] = [
                ['SyncNameOwner', () => syncNameOwnerBody({ labelHash: h, newOwner: stranger.address, expiresAt: bc.now! + YEAR })],
                ['UpdateNameExpiry', () => updateNameExpiryBody({ labelHash: h, newExpiresAt: bc.now! + 3 * YEAR })],
                ['DeleteName', () => deleteNameBody(h)],
                ['SetRecord', () => setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(stranger.address) })],
                ['ChangeAdmin', () => resolverChangeAdminBody(stranger.address)],
                ['AcceptAdmin', () => resolverAcceptAdminBody()],
                ['CancelAdmin', () => resolverCancelAdminBody()],
                ['SetRegistrar', () => setResolverRegistrarBody(stranger.address)],
                ['ApplyRegistrar', () => applyRegistrarBody()],
                ['CancelRegistrar', () => cancelRegistrarBody()],
                ['LockHandover', () => resolverLockHandoverBody()],
            ];

            // Each cell is run on a FRESH snapshot so one success cannot mask
            // the next probe.
            const snap = bc.snapshot();
            const table: string[] = [];
            for (const [opName, mk] of ops) {
                const row: string[] = [];
                for (const [sName, who] of senders) {
                    await bc.loadFrom(snap);
                    const e = exitOf(await who.send({ to: res, value: GRAM('0.5'), body: mk() }), res);
                    row.push(`${sName}=${e}`);
                }
                table.push(`${opName.padEnd(17)} ${row.join('  ')}`);
            }
            await bc.loadFrom(snap);
            console.log(`\n--- ${locked ? 'LOCKED' : 'BOOTSTRAP'} ---\n` + table.join('\n'));
        });
    }
});

// ------------------------------------------------------- R7-12 end to end
describe('E · R7-12 bypass, end to end against the real registrar', () => {
    let s: Stack;

    it('E1 the successor accepts a resolver whose trust anchor is already the attacker`s', async () => {
        s = await deployStack({ fund: '400' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });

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

        // --- the handover. The resolver is locked (production posture).
        const successor = await s.bc.treasury('successor');
        const mallory = await s.bc.treasury('mallory');   // departing admin's own wallet
        await s.admin.send({ to: s.resolver, value: GRAM('0.3'), body: resolverLockHandoverBody() });

        // departing admin stages the registrar swap first, the succession an hour later
        await s.admin.send({ to: s.resolver, value: GRAM('0.3'), body: setResolverRegistrarBody(mallory.address) });
        s.bc.now! += 3600;
        await s.admin.send({ to: s.resolver, value: GRAM('0.3'), body: resolverChangeAdminBody(successor.address) });
        const st = await handover(s.bc, s.resolver);

        // registrar timer ripens first; ApplyRegistrar is permissionless
        s.bc.now = st.pendingRegistrarAt;
        const bystander = await s.bc.treasury('bystander');
        expect(exitOf(await bystander.send({ to: s.resolver, value: GRAM('0.3'), body: applyRegistrarBody() }),
                      s.resolver)).toBe(0);

        // the successor accepts; R7-12 clears a slot that has already fired
        s.bc.now = st.pendingAdminAt;
        expect(exitOf(await successor.send({ to: s.resolver, value: GRAM('0.3'), body: resolverAcceptAdminBody() }),
                      s.resolver)).toBe(0);
        const after = await handover(s.bc, s.resolver);
        expect(after.admin.toString()).toBe(successor.address.toString());
        expect(after.registrar.toString()).toBe(mallory.address.toString());

        // --- consequence: mallory now owns the namespace's resolution
        expect(exitOf(await mallory.send({ to: s.resolver, value: GRAM('0.5'),
            body: syncNameOwnerBody({ labelHash: h, newOwner: mallory.address, expiresAt: s.bc.now! + YEAR }) }),
            s.resolver)).toBe(0);
        expect(await ownerOf(s.bc, s.resolver, h)).toBe(mallory.address.toString());
        await mallory.send({ to: s.resolver, value: GRAM('0.3'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(mallory.address) }) });
        expect(parseWalletRecord((await resolve(s.bc, s.resolver, NAME)).value!).toString())
            .toBe(mallory.address.toString());

        // the registry still says alice owns it. Resolution and ownership now disagree.
        expect((await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]))
            .stackReader.readAddress().toString()).toBe(alice.address.toString());

        // and the real owner cannot repair it
        expect(exitOf(await alice.send({ to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) }),
            s.resolver)).toBe(403);

        // the new admin's only remedy is another 48h stage-and-apply, during
        // which mallory keeps the anchor
        expect(exitOf(await successor.send({ to: s.resolver, value: GRAM('0.3'),
            body: setResolverRegistrarBody(s.registrar) }), s.resolver)).toBe(0);
        expect((await handover(s.bc, s.resolver)).registrar.toString()).toBe(mallory.address.toString());
    });

    it('E2 baseline: with the ordering R7Handover tests, R7-12 does hold', async () => {
        // proves the difference is the ORDERING, not the mechanism
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        const admin = await bc.treasury('a'); const reg = await bc.treasury('r');
        const cfg = { admin: admin.address, registrar: reg.address };
        const res = resolverAddress(RES_CODE(), cfg);
        await bc.sendMessage(internal({ from: admin.address, to: res, value: GRAM('20'),
            body: beginCell().endCell(), stateInit: { code: RES_CODE(), data: resolverStorageCell(cfg) } }));
        const next = await bc.treasury('n'); const evil = await bc.treasury('e');
        await admin.send({ to: res, value: GRAM('0.3'), body: resolverLockHandoverBody() });
        await admin.send({ to: res, value: GRAM('0.3'), body: resolverChangeAdminBody(next.address) });
        await admin.send({ to: res, value: GRAM('0.3'), body: setResolverRegistrarBody(evil.address) });
        bc.now! += TL + 1;
        await next.send({ to: res, value: GRAM('0.3'), body: resolverAcceptAdminBody() });
        expect((await handover(bc, res)).registrar.toString()).toBe(reg.address.toString());
    });
});

// ---------------------------------------------------- misc round-2 follow ups
describe('F · follow-ups from round 1', () => {
    async function bare() {
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        const admin = await bc.treasury('bareAdmin');
        const reg = await bc.treasury('bareReg');
        const cfg = { admin: admin.address, registrar: reg.address };
        const res = resolverAddress(RES_CODE(), cfg);
        await bc.sendMessage(internal({ from: admin.address, to: res, value: GRAM('20'),
            body: beginCell().endCell(), stateInit: { code: RES_CODE(), data: resolverStorageCell(cfg) } }));
        return { bc, res, admin, reg };
    }

    it('F1 UpdateNameExpiry(0) pins a name resolvable forever and cannot be undone', async () => {
        const b = await bare();
        const alice = await b.bc.treasury('alice');
        const h = H('\u{1F947}\u{1F31F}');
        await b.reg.send({ to: b.res, value: GRAM('1'),
            body: syncNameOwnerBody({ labelHash: h, newOwner: alice.address, expiresAt: b.bc.now! + YEAR }) });
        expect(exitOf(await b.reg.send({ to: b.res, value: GRAM('0.3'),
            body: updateNameExpiryBody({ labelHash: h, newExpiresAt: 0 }) }), b.res)).toBe(0);
        b.bc.now! += 20 * YEAR;
        expect((await term(b.bc, b.res, h)).live).toBe(true);
        expect(exitOf(await b.reg.send({ to: b.res, value: GRAM('0.3'),
            body: updateNameExpiryBody({ labelHash: h, newExpiresAt: b.bc.now! + YEAR }) }), b.res)).toBe(408);
        // SyncNameOwner is the only escape
        expect(exitOf(await b.reg.send({ to: b.res, value: GRAM('0.3'),
            body: syncNameOwnerBody({ labelHash: h, newOwner: alice.address, expiresAt: b.bc.now! + YEAR }) }), b.res)).toBe(0);
        expect((await term(b.bc, b.res, h)).expiresAt).toBe(b.bc.now! + YEAR);
    });

    it('F2 a pending nomination never expires — it can be accepted years later', async () => {
        const b = await bare();
        const next = await b.bc.treasury('next');
        await b.admin.send({ to: b.res, value: GRAM('0.3'), body: resolverLockHandoverBody() });
        await b.admin.send({ to: b.res, value: GRAM('0.3'), body: resolverChangeAdminBody(next.address) });
        b.bc.now! += 20 * YEAR;
        expect(exitOf(await next.send({ to: b.res, value: GRAM('0.3'), body: resolverAcceptAdminBody() }), b.res)).toBe(0);
        expect((await handover(b.bc, b.res)).admin.toString()).toBe(next.address.toString());
    });

    it('F3 C4 identity check: third-party registration naming the old owner revives records', async () => {
        const s = await deployStack({ fund: '400' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
        const alice = await s.bc.treasury('alice');
        const mallory = await s.bc.treasury('mallory');
        const NAME = '\u{1F30A}\u{1F40B}';
        const h = regNameHash(NAME);
        const content = uriSuffixCell(NAME);
        await alice.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, 5n, alice.address)) });
        s.bc.now! += 120;
        await alice.send({ to: s.registrar, value: GRAM('60'),
            body: revealBody({ nameHash: h, salt: 5n, emojiCount: 2, numYears: 1, newOwner: alice.address, name: NAME, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, 4102444800, s.registrar, alice.address) }) });
        await alice.send({ to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        const t = await term(s.bc, s.resolver, h);
        s.bc.now = t.expiresAt + GRACE + 10;
        expect((await resolve(s.bc, s.resolver, NAME)).value).toBeNull();   // lapsed: silent

        await mallory.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, 6n, mallory.address)) });
        s.bc.now! += 120;
        expect(exitOf(await mallory.send({ to: s.registrar, value: GRAM('60'),
            body: revealBody({ nameHash: h, salt: 6n, emojiCount: 2, numYears: 1, newOwner: alice.address, name: NAME, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, 4102444800, s.registrar, mallory.address) }) }),
            s.registrar)).toBe(0);
        const r = await resolve(s.bc, s.resolver, NAME);
        console.log('F3 revived record =', r.value === null ? 'null' : parseWalletRecord(r.value).toString(),
                    ' alice =', alice.address.toString());
        expect(await ownerOf(s.bc, s.resolver, h)).toBe(alice.address.toString());
        expect(r.value).not.toBeNull();
        expect(parseWalletRecord(r.value!).toString()).toBe(alice.address.toString());
    });
});
