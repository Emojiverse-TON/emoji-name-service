// R9AdminBounds.spec.ts — R9-5. THREE ADMIN/HOLDER POWERS THAT NEEDED BOUNDING.
//
// These came out of the round-9 audit of the NFT layer. The triage rule applied
// was: an admin-only discrepancy is acceptable unless it impedes operability or
// reaches HOLDERS. All three below reach holders, so all three are fixed. Two
// findings that were genuinely admin-only (SetRoyalty's destination, ApplyMinter
// clearing a staged resolver) were deliberately left alone — see ROUND9_FINDINGS.
//
//   R9-5a  SetContent applied INSTANTLY, while every other handover on the
//          collection stages 48h. `get_nft_content` reads `commonContent` at CALL
//          time, so one message repoints the metadata AND image origin of every
//          NFT ever minted — retroactively. Largest blast radius on the contract,
//          least protection.
//
//   R9-5b  UpdateExpiryReq accepted PERMANENT_EXPIRY from the ADMIN, while Mint
//          has always required minter origin for it. The item's UpdateExpiry is
//          EXTEND-ONLY, so the write is irreversible by anyone including the
//          registrar: the registry keeps lapsing the name on schedule and
//          re-issues it, while the old item says never-expires and keeps trading.
//
//   R9-5c  AskTransfer had no workchain check. The reference nft-item.fc throws
//          333 (`force_chain`); ours accepted any workchain, and a transfer is
//          irreversible. This codebase already reached the same conclusion from
//          the other direction in F-11 / R7-17 for partner payouts.

import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, toNano } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { deployStack, GRAM, YEAR, exitOf, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody,
} from '../wrappers/EmojiRegistrarV4';
import {
    setContentBody, applyContentBody, cancelContentBody, uriPrefixCell,
    offchainContentCell, updateExpiryBody, transferBody, setResolverBody,
    changeAdminBody, acceptAdminBody, lockHandoverBody, announceMinterBody } from '../wrappers/EmojiNft';

const ERR_NOT_ADMIN = 401;
const ERR_BAD_CONTENT = 409;
const ERR_TIMELOCK_ACTIVE = 411;
const ERR_NOTHING_PENDING = 412;
const ERR_EXPIRY_OUT_OF_RANGE = 408;
/** R17-8: the collection's term ops are minter-only now. */
const ERR_NOT_MINTER = 402;
const ERR_BAD_WORKCHAIN = 333;
const PERMANENT_EXPIRY = 0xffffffff;
const TIMELOCK = 172800;

const BASE_A = 'https://api.emojiverse.xyz/item/';
const BASE_B = 'https://evil.example/item/';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

const asMinter = (body: any, value = GRAM('0.3')) =>
    s.bc.sendMessage(internal({ from: s.registrar, to: s.collection, value, body, bounce: true }));

async function commonContent(): Promise<string> {
    const r = await s.bc.runGetMethod(s.collection, 'get_nft_content', [
        { type: 'int', value: 0n } as any,
        { type: 'cell', cell: uriSuffixCell('x') } as any]);
    const c = r.stackReader.readCell();
    const p = c.beginParse(); p.loadUint(8);
    return p.loadBuffer(p.remainingBits / 8).toString('utf8');
}

const setContent = (base: string) => setContentBody(
    offchainContentCell('https://api.emojiverse.xyz/collection.json'), uriPrefixCell(base));

// USE THE WRAPPERS. The first draft of this suite hand-rolled 0x61b4dd34 for
// ChangeAdmin and 0x61b4dd39 for AcceptAdmin; neither opcode exists, so the
// handover silently never happened and the R8-6 test "failed" against a contract
// that was correct. Same class as the initOrReassignBody defect this round found.
async function lockHandover() {
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: lockHandoverBody() });
}

async function register(name: string, salt: bigint, who: SandboxContract<TreasuryContract>) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    await who.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(h, salt, who.address)) });
    s.bc.now! += 120;
    const r = await who.send({ to: s.registrar, value: GRAM('60'),
        body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: who.address,
            name, content,
            signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, who.address) }) });
    return { h, exit: exitOf(r, s.registrar) };
}

beforeEach(async () => {
    s = await deployStack({ fund: '300' });
    alice = await s.bc.treasury('alice');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(s.resolver) });
});

// ===========================================================================
// R9-5a — SetContent stages behind 48 hours
// ===========================================================================
describe('R9-5a  the metadata base URL cannot be repointed instantly', () => {
    it('BOOTSTRAP: before LockHandover it applies immediately — the deploy path', async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setContent(BASE_A) });
        expect(await commonContent()).toBe(BASE_A);
    });

    it('AFTER LOCK: it stages, and the live value does not move', async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setContent(BASE_A) });
        await lockHandover();
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setContent(BASE_B) });
        expect(await commonContent(), 'live value must be untouched').toBe(BASE_A);
    });

    it('the staged change is VISIBLE for the whole window — a timelock nobody can see buys nothing', async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setContent(BASE_A) });
        await lockHandover();
        const before = await s.bc.runGetMethod(s.collection, 'handover_content', []);
        expect(before.stackReader.readCellOpt()).toBeNull();
        before.stackReader.readCellOpt();
        expect(before.stackReader.readNumber()).toBe(0);

        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setContent(BASE_B) });
        const after = await s.bc.runGetMethod(s.collection, 'handover_content', []);
        after.stackReader.readCellOpt();
        const pendingCommon = after.stackReader.readCellOpt()!;
        const p = pendingCommon.beginParse();
        expect(p.loadBuffer(p.remainingBits / 8).toString('utf8')).toBe(BASE_B);
        expect(after.stackReader.readNumber()).toBe(s.bc.now! + TIMELOCK);
    });

    it('applying early is refused; applying after 48h lands', async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setContent(BASE_A) });
        await lockHandover();
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setContent(BASE_B) });

        s.bc.now! += TIMELOCK - 10;
        const early = await alice.send({ to: s.collection, value: GRAM('0.1'), body: applyContentBody() });
        expect(exitOf(early, s.collection)).toBe(ERR_TIMELOCK_ACTIVE);
        expect(await commonContent()).toBe(BASE_A);

        s.bc.now! += 20;
        const late = await alice.send({ to: s.collection, value: GRAM('0.1'), body: applyContentBody() });
        expect(exitOf(late, s.collection)).toBe(0);
        expect(await commonContent()).toBe(BASE_B);
    });

    it('apply is PERMISSIONLESS — a lost admin key must not strand a public migration', async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setContent(BASE_A) });
        await lockHandover();
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setContent(BASE_B) });
        s.bc.now! += TIMELOCK + 1;
        const stranger = await s.bc.treasury('stranger');
        expect(exitOf(await stranger.send({ to: s.collection, value: GRAM('0.1'), body: applyContentBody() }),
                      s.collection)).toBe(0);
        expect(await commonContent()).toBe(BASE_B);
    });

    it('the admin can cancel a staged change; a stranger cannot', async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setContent(BASE_A) });
        await lockHandover();
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setContent(BASE_B) });
        const stranger = await s.bc.treasury('stranger');
        expect(exitOf(await stranger.send({ to: s.collection, value: GRAM('0.1'), body: cancelContentBody() }),
                      s.collection)).toBe(ERR_NOT_ADMIN);
        expect(exitOf(await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: cancelContentBody() }),
                      s.collection)).toBe(0);
        s.bc.now! += TIMELOCK + 1;
        expect(exitOf(await alice.send({ to: s.collection, value: GRAM('0.1'), body: applyContentBody() }),
                      s.collection)).toBe(ERR_NOTHING_PENDING);
        expect(await commonContent()).toBe(BASE_A);
    });

    it('R8-6 APPLIED TO THE NEW SLOT: a staged change does not survive an admin handover', async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setContent(BASE_A) });
        await lockHandover();
        const successor = await s.bc.treasury('successor');
        // outgoing admin stages a content repoint, then hands over
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setContent(BASE_B) });
        expect(exitOf(await s.admin.send({ to: s.collection, value: GRAM('0.1'),
            body: changeAdminBody(successor.address) }), s.collection)).toBe(0);
        s.bc.now! += TIMELOCK + 1;
        expect(exitOf(await successor.send({ to: s.collection, value: GRAM('0.1'),
            body: acceptAdminBody() }), s.collection), 'the handover must actually land').toBe(0);

        const view = await s.bc.runGetMethod(s.collection, 'handover_content', []);
        view.stackReader.readCellOpt(); view.stackReader.readCellOpt();
        expect(view.stackReader.readNumber(), 'the stage must be cleared').toBe(0);
        s.bc.now! += TIMELOCK + 1;
        expect(exitOf(await alice.send({ to: s.collection, value: GRAM('0.1'), body: applyContentBody() }),
                      s.collection)).toBe(ERR_NOTHING_PENDING);
        expect(await commonContent()).toBe(BASE_A);
    });

    it('R9-4 validation still runs BEFORE anything is staged', async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setContent(BASE_A) });
        await lockHandover();
        // no trailing slash
        expect(exitOf(await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: setContent('https://evil.example/item') }), s.collection)).toBe(ERR_BAD_CONTENT);
        // ragged
        expect(exitOf(await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: setContentBody(offchainContentCell('https://x/c.json'),
                beginCell().storeBuffer(Buffer.from('https://x/')).storeUint(1, 3).endCell()) }),
            s.collection)).toBe(ERR_BAD_CONTENT);
        const view = await s.bc.runGetMethod(s.collection, 'handover_content', []);
        view.stackReader.readCellOpt(); view.stackReader.readCellOpt();
        expect(view.stackReader.readNumber(), 'nothing may be staged by a rejected call').toBe(0);
    });
});

// ===========================================================================
// R9-5b — only the registrar may declare a name perpetual
// ===========================================================================
// R17-8 / R18-C1. THE ADMIN ARM ON `UpdateExpiryReq` IS GONE.
//
// R9-5b bounded what the collection ADMIN could write into a live item's term:
// PERMANENT was minter-only, ordinary extensions had to stay inside the 10-year
// horizon. R17-8 showed the bound was not the problem — the ARM was. Any term
// the admin wrote was irreversible (the item's UpdateExpiry is extend-only and
// `PushTerm` answers 414 on the way back), so an admin extension divorced the NFT
// from the registry: past the registry's expiry + grace the registrar reports
// `isAvailable = true` while the item still reports itself in grace, and the
// lapsed holder can still SELL the NFT to a buyer who gets nothing.
//
// The fix removes `storage.admin` from the sender set entirely, so every case
// below now answers 402 ERR_NOT_MINTER from the admin. The MINTER arm — the only
// arm any runbook, script or integration path uses — is bit-for-bit unchanged,
// so each test keeps its original probe on that side.
//
// A8 in audit/round18/collection/C1_admin_term_inflation.spec.ts is why removal
// beat gating: the item refuses a term write on an UNOWNED item before it looks
// at anything else, so the arm's only reachable effect was on a live item, which
// is exactly the harm. There was no seeding case to preserve — seeding carries
// the term on `Mint`.
describe('R9-5b  the term is MINTER-ONLY, on both paths (R17-8: the admin arm is gone)', () => {
    it('UpdateExpiryReq: the ADMIN is refused outright (402), the MINTER is not', async () => {
        const a = await register('💎🌟', 11n, alice);
        expect(a.exit).toBe(0);
        const term0 = (await s.bc.runGetMethod(s.itemAddr(a.h), 'get_name_record', []))
            .stackReader.readBigNumber();
        // was ERR_EXPIRY_OUT_OF_RANGE (408) — refused for the VALUE. Now refused
        // for the SENDER, before the value is looked at.
        expect(exitOf(await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: updateExpiryBody({ nameHash: a.h, newExpiresAt: PERMANENT_EXPIRY }) }),
            s.collection)).toBe(ERR_NOT_MINTER);
        expect((await s.bc.runGetMethod(s.itemAddr(a.h), 'get_name_record', []))
            .stackReader.readBigNumber(), 'a refused write must not land').toBe(term0);
        // the minter still gets the sentinel through, unchanged
        expect(exitOf(await asMinter(
            updateExpiryBody({ nameHash: a.h, newExpiresAt: PERMANENT_EXPIRY })),
            s.collection)).toBe(0);
    });

    it('the MINTER keeps every ordinary extension inside the 10-year horizon', async () => {
        const a = await register('🌟💎', 12n, alice);
        const now = s.bc.now!;
        // R7-3's horizon is unchanged where it still applies — on the minter arm.
        expect(exitOf(await asMinter(
            updateExpiryBody({ nameHash: a.h, newExpiresAt: now + 5 * YEAR })),
            s.collection)).toBe(0);
        expect(exitOf(await asMinter(
            updateExpiryBody({ nameHash: a.h, newExpiresAt: now + 11 * YEAR })),
            s.collection)).toBe(ERR_EXPIRY_OUT_OF_RANGE);
        // …and the admin cannot write EITHER of them any more — not the legal one
        // and not the illegal one. This is the R17-8 repair, pinned.
        expect(exitOf(await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: updateExpiryBody({ nameHash: a.h, newExpiresAt: now + 5 * YEAR }) }),
            s.collection)).toBe(ERR_NOT_MINTER);
        expect(exitOf(await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: updateExpiryBody({ nameHash: a.h, newExpiresAt: now + 11 * YEAR }) }),
            s.collection)).toBe(ERR_NOT_MINTER);
    });

    it('0xFFFFFFFE stays refused — it is the un-recognisable brick, not the sentinel', async () => {
        const a = await register('💎💎', 13n, alice);
        // the admin is now refused for being the admin (402), before the value
        expect(exitOf(await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: updateExpiryBody({ nameHash: a.h, newExpiresAt: 0xfffffffe }) }),
            s.collection)).toBe(ERR_NOT_MINTER);
        // and the MINTER is still refused for the VALUE (408) — the point of the test
        expect(exitOf(await asMinter(updateExpiryBody({ nameHash: a.h, newExpiresAt: 0xfffffffe })),
            s.collection)).toBe(ERR_EXPIRY_OUT_OF_RANGE);
    });
});

// ===========================================================================
// R9-5c — a holder cannot transfer a name off the basechain
// ===========================================================================
describe('R9-5c  transfers are basechain-only, as the reference item is', () => {
    it('a masterchain destination is refused with 333, the reference code', async () => {
        const a = await register('🚀🌙', 14n, alice);
        expect(a.exit).toBe(0);
        const mc = new Address(-1, Buffer.alloc(32, 9));
        const r = await alice.send({ to: s.itemAddr(a.h), value: GRAM('0.2'),
            body: transferBody({ newOwner: mc, responseDestination: alice.address, forwardTonAmount: 0n }) });
        expect(exitOf(r, s.itemAddr(a.h))).toBe(ERR_BAD_WORKCHAIN);
    });

    it('the name stays with its owner after the refused transfer', async () => {
        const a = await register('🌙🚀', 15n, alice);
        const mc = new Address(-1, Buffer.alloc(32, 9));
        await alice.send({ to: s.itemAddr(a.h), value: GRAM('0.2'),
            body: transferBody({ newOwner: mc, responseDestination: alice.address, forwardTonAmount: 0n }) });
        const d = await s.bc.runGetMethod(s.itemAddr(a.h), 'get_nft_data');
        d.stackReader.readBigNumber(); d.stackReader.readBigNumber(); d.stackReader.readAddress();
        expect(d.stackReader.readAddressOpt()!.toString()).toBe(alice.address.toString());
    });

    it('an ordinary basechain transfer still works', async () => {
        const a = await register('🚀🚀', 16n, alice);
        const bob = await s.bc.treasury('bob');
        const r = await alice.send({ to: s.itemAddr(a.h), value: GRAM('0.3'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }) });
        expect(exitOf(r, s.itemAddr(a.h))).toBe(0);
        const d = await s.bc.runGetMethod(s.itemAddr(a.h), 'get_nft_data');
        d.stackReader.readBigNumber(); d.stackReader.readBigNumber(); d.stackReader.readAddress();
        expect(d.stackReader.readAddressOpt()!.toString()).toBe(bob.address.toString());
    });
});
