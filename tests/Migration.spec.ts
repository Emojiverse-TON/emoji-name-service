import { announceMinterBody } from '../wrappers/EmojiNft';
// Migration.spec.ts — AdminImport, the narrow door out of an immutable registrar.
//
// The contracts carry no SETCODE. That is what makes "renewals can never rise"
// and "the cap is one number, forever" true rather than aspirational — and it
// means a defect found after launch is answered by a NEW registrar, not a code
// swap. AdminImport is the only piece that path was missing: AdminMint computes
// now + numYears*YEAR, so it cannot carry a holder's exact remaining term.
//
// These tests pin what it can do, and — more importantly — what it cannot.

import { describe, it, expect, beforeEach } from 'vitest';
import { Address } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, YEAR, GRACE, exitOf, Stack, sigUntil, ADMIN_PATH_VALUE } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    adminImportBody, lockImportsBody, startAuctionBody, signAttestationV2,
    setNftCollectionBody, addResolverBody, renewV2Body, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';

const ERR_NOT_ADMIN = 401, ERR_NAME_TAKEN = 405, ERR_INSUFFICIENT = 406;
const ERR_BAD_SIG = 402, ERR_SKIN_TONE = 440, ERR_CONFUSABLE = 450;
const ERR_AUCTION_EXISTS = 428, ERR_IMPORTS_LOCKED = 452, ERR_BAD_IMPORT_TERM = 453;

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();
const bool = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBoolean();

async function importName(name: string, count: number, owner: Address,
                          expiresAt: number, isPermanent = false,
                          from?: SandboxContract<TreasuryContract>, value = ADMIN_PATH_VALUE) {
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    const sender = from ?? s.admin;
    const res = await sender.send({ to: s.registrar, value,
        body: adminImportBody({ nameHash, emojiCount: count, expiresAt, isPermanent,
            owner, name, content,
            signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, sigUntil(), s.registrar, sender.address, 0n, ATT_PURPOSE.adminImport) }) });
    return { nameHash, exit: exitOf(res, s.registrar) };
}

async function register(buyer: SandboxContract<TreasuryContract>, name: string, count: number) {
    const nameHash = regNameHash(name);
    const salt = BigInt('0x' + Buffer.from(name + Math.random()).toString('hex').slice(0, 32));
    const content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    s.bc.now! += 120;
    const res = await buyer.send({ to: s.registrar, value: GRAM('60'),
        body: revealBody({ nameHash, salt, emojiCount: count, numYears: 1,
            newOwner: buyer.address, name, content,
            signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
    return { nameHash, exit: exitOf(res, s.registrar) };
}

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    bob = await s.bc.treasury('bob');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
});

describe('AdminImport — what it can do', () => {
    it('carries an exact remaining term, not a rounded year', async () => {
        // a holder 137 days into a 1-year term keeps precisely what is left
        const exact = s.bc.now! + YEAR - 137 * 86400;
        const { nameHash, exit } = await importName('🚀🌙', 2, alice.address, exact);
        expect(exit).toBe(0);
        expect(await num(s.registrar, 'expiryOf', [nameHash])).toBe(BigInt(exact));
    });

    it('carries permanence, and the flag reads true for integrators', async () => {
        const { nameHash, exit } = await importName('👑', 1, alice.address, 0, true);
        expect(exit).toBe(0);
        expect(await bool(s.registrar, 'isPermanent', [nameHash])).toBe(true);
        expect(await bool(s.registrar, 'isAvailable', [nameHash])).toBe(false);
        expect(await num(s.registrar, 'expiryOf', [nameHash])).toBe(0xFFFFFFFFn);
    });

    it('an imported name behaves like any other: renewable, and it resolves', async () => {
        const exp = s.bc.now! + YEAR;
        const { nameHash } = await importName('🎨🎭', 2, alice.address, exp);
        const r = await bob.send({ to: s.registrar, value: GRAM('20'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        expect(exitOf(r, s.registrar), 'renewal is permissionless as usual').toBe(0);
        expect(await num(s.registrar, 'expiryOf', [nameHash])).toBe(BigInt(exp + YEAR));

        const owner = await s.bc.runGetMethod(s.resolver, 'name_owner',
            [{ type: 'int', value: nameHash } as any]);
        expect(owner.stackReader.readAddressOpt()?.toString()).toBe(alice.address.toString());
    });

    it('imports counted as registrations for traction reporting', async () => {
        const before = await num(s.registrar, 'totalNames');
        await importName('🌊🐋', 2, alice.address, s.bc.now! + YEAR);
        expect(await num(s.registrar, 'totalNames')).toBe(before + 1n);
    });
});

describe('AdminImport — what it must NOT do', () => {
    it('can never overwrite a live name', async () => {
        const { nameHash } = await register(alice, '🔥🐍', 2);
        const { exit } = await importName('🔥🐍', 2, bob.address, s.bc.now! + YEAR);
        expect(exit).toBe(ERR_NAME_TAKEN);
        const owner = await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: nameHash } as any]);
        expect(owner.stackReader.readAddress().toString()).toBe(alice.address.toString());
    });

    it('can never overwrite a LAPSED name either — stricter than AdminMint', async () => {
        await register(alice, '💱💲', 2);
        s.bc.now! += YEAR + GRACE + 1;            // fully released; AdminMint would allow this
        const { exit } = await importName('💱💲', 2, bob.address, s.bc.now! + YEAR);
        expect(exit, 'import may only ever CREATE').toBe(ERR_NAME_TAKEN);
    });

    it('cannot clobber a live auction lot', async () => {
        const name = '💎💎', nameHash = regNameHash(name), content = uriSuffixCell(name);
        await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: startAuctionBody({ nameHash, emojiCount: 2, numYears: 1,
                startBid: GRAM('300'), duration: 86400, name, content,
                signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        const { exit } = await importName(name, 2, alice.address, s.bc.now! + YEAR);
        expect(exit).toBe(ERR_AUCTION_EXISTS);
    });

    it('cannot grant a term beyond MAX_TOTAL_TERM — F-2 still binds', async () => {
        const horizon = Number(await num(s.registrar, 'maxTotalTerm'));
        const { exit } = await importName('🎯🎪', 2, alice.address, s.bc.now! + horizon + 86400);
        expect(exit).toBe(ERR_BAD_IMPORT_TERM);
    });

    it('cannot bypass the namespace rules', async () => {
        expect((await importName('👍🏽👍🏽', 2, alice.address, s.bc.now! + YEAR)).exit).toBe(ERR_SKIN_TONE);
        expect((await importName('🙁🙁', 2, alice.address, s.bc.now! + YEAR)).exit).toBe(ERR_CONFUSABLE);
    });

    it('is admin-only and requires a valid attestation', async () => {
        expect((await importName('🌟💫', 2, alice.address, s.bc.now! + YEAR, false, alice)).exit)
            .toBe(ERR_NOT_ADMIN);

        const name = '📕📗', nameHash = regNameHash(name), content = uriSuffixCell(name);
        const forged = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: adminImportBody({ nameHash, emojiCount: 2, expiresAt: s.bc.now! + YEAR,
                owner: alice.address, name, content, signature: Buffer.alloc(64, 1) }) });
        expect(exitOf(forged, s.registrar)).toBe(ERR_BAD_SIG);
    });

    it('must be funded for the ops budget like any other issuance', async () => {
        const { exit } = await importName('🐝🍯', 2, alice.address, s.bc.now! + YEAR,
            false, undefined, GRAM('0.05'));
        expect([ERR_INSUFFICIENT, -14]).toContain(exit);
    });
});

describe('LockImports — the door closes for good', () => {
    it('is one-way: after locking, no import ever succeeds again', async () => {
        expect(await bool(s.registrar, 'importsLocked')).toBe(false);
        expect((await importName('🚀🌙', 2, alice.address, s.bc.now! + YEAR)).exit).toBe(0);

        const lock = await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: lockImportsBody() });
        expect(exitOf(lock, s.registrar)).toBe(0);
        expect(await bool(s.registrar, 'importsLocked')).toBe(true);

        expect((await importName('🎨🎭', 2, alice.address, s.bc.now! + YEAR)).exit)
            .toBe(ERR_IMPORTS_LOCKED);
        // and locking twice is harmless
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: lockImportsBody() }), s.registrar)).toBe(0);
        expect(await bool(s.registrar, 'importsLocked')).toBe(true);
    });

    it('only admin can close it', async () => {
        const r = await alice.send({ to: s.registrar, value: GRAM('0.1'), body: lockImportsBody() });
        expect(exitOf(r, s.registrar)).toBe(ERR_NOT_ADMIN);
        expect(await bool(s.registrar, 'importsLocked')).toBe(false);
    });

    it('locking imports does not disturb normal registration', async () => {
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: lockImportsBody() });
        expect((await register(alice, '🌈✨', 2)).exit).toBe(0);
    });
});
