import { announceMinterBody } from '../wrappers/EmojiNft';
// R8StaleBinding.spec.ts — A RENEWAL MUST NOT RESURRECT A DEAD BINDING.
//
// Found by three independent audit lenses (expiry/grace, cross-contract sync,
// authorization) converging on one mechanism in `UpdateNameExpiry`.
//
// Past `expiresAt + GRACE` a name is nobody's: `isResolvable()` is false, so
// `dnsresolve` returns 0 and `SetRecord` is refused. But the entry stays in the
// dictionary with the LAST holder's owner and records still in it. The handler
// used to re-arm whatever it found, so one ordinary renewal made that dead entry
// live again — with the seller's owner and the seller's wallet record.
//
// Consequences, all three reproduced by the auditors before the fix:
//   1. the resolver answers the SELLER's address for a name the BUYER owns
//   2. the buyer cannot repair it — SetRecord checks entry.owner, returns 403
//   3. the seller regains write access and can re-point the live name anywhere
//
// R8-2 drops a dead entry instead of extending it. The name reverts to unknown,
// and the authoritative `SyncNameOwner` the registrar sends on every issuance
// re-creates it with the right owner and no records.

import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { deployStack, GRAM, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody,
} from '../wrappers/EmojiRegistrarV4';
import {
    setRecordBody, walletRecordCell, CATEGORY_WALLET,
} from '../wrappers/EmojiResolverV2';

const GRACE = 7776000;          // 90 days, matches the registrar and the item
const YEAR = 31536000;
const OP_UPDATE_EXPIRY = 0x9f81b3d2;
const OP_SYNC_OWNER = 0xb2033a58;

let s: Stack;
let seller: SandboxContract<TreasuryContract>;
let buyer: SandboxContract<TreasuryContract>;

const NAME = '\u{1F680}\u{1F319}';

/** Exactly what the registrar sends on a renewal. */
const updateExpiryBody = (labelHash: bigint, newExpiresAt: number) =>
    beginCell().storeUint(OP_UPDATE_EXPIRY, 32).storeUint(0, 64)
        .storeUint(labelHash, 256).storeUint(newExpiresAt, 32).endCell();

/** Exactly what the registrar sends on issuance. */
const syncOwnerBody = (labelHash: bigint, owner: Address, expiresAt: number) =>
    beginCell().storeUint(OP_SYNC_OWNER, 32).storeUint(0, 64)
        .storeUint(labelHash, 256).storeAddress(owner).storeUint(expiresAt, 32).endCell();

async function ask(bytes: Buffer) {
    const r = await s.bc.runGetMethod(s.resolver, 'dnsresolve', [
        { type: 'slice', cell: beginCell().storeBuffer(bytes).endCell() } as any,
        { type: 'int', value: CATEGORY_WALLET } as any,
    ]);
    if (r.exitCode !== 0) return { bits: -1, addr: null as Address | null };
    const bits = Number((r.stack[0] as any).value);
    const e: any = r.stack[1];
    const c: Cell | null = e?.type === 'cell' ? e.cell : null;
    let addr: Address | null = null;
    if (c) { const p = c.beginParse(); if (p.loadUint(16) === 0x9fd3) addr = p.loadAddress(); }
    return { bits, addr };
}

async function nameOwner(labelHash: bigint) {
    const r = await s.bc.runGetMethod(s.resolver, 'name_owner',
        [{ type: 'int', value: labelHash } as any]);
    return r.stackReader.readAddressOpt();
}

const query = () => Buffer.concat([Buffer.from(NAME, 'utf8'), Buffer.from([0])]);

async function registerToSeller() {
    const nameHash = regNameHash(NAME);
    const salt = 0xd00dn;
    const content = uriSuffixCell(NAME);
    await seller.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, seller.address)) });
    s.bc.now! += 120;
    await seller.send({ to: s.registrar, value: GRAM('120'),
        body: revealBody({ nameHash, salt, emojiCount: 2, numYears: 1, newOwner: seller.address,
            name: NAME, content,
            signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar, seller.address) }) });
    await seller.send({ to: s.resolver, value: GRAM('0.1'),
        body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
            record: walletRecordCell(seller.address) }) });
    return nameHash;
}

beforeEach(async () => {
    s = await deployStack();
    seller = await s.bc.treasury('seller');
    buyer = await s.bc.treasury('buyer');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
});

describe('R8-2 · a renewal cannot resurrect a dead binding', () => {
    it('the seller\'s record really is live before the name dies', async () => {
        const h = await registerToSeller();
        expect((await ask(query())).addr?.toString()).toBe(seller.address.toString());
        expect((await nameOwner(h))?.toString()).toBe(seller.address.toString());
    });

    it('past expiry + grace the name stops resolving (F-6, unchanged)', async () => {
        await registerToSeller();
        s.bc.now! += YEAR + GRACE + 1;
        expect((await ask(query())).bits).toBe(0);
    });

    it('THE FIX: renewing a dead entry drops it instead of re-arming the seller', async () => {
        const h = await registerToSeller();
        s.bc.now! += YEAR + GRACE + 1;                       // the name is nobody's

        // an ordinary renewal, sent by the registrar exactly as it would be
        await s.bc.sendMessage(internal({
            from: s.registrar, to: s.resolver, value: GRAM('0.1'),
            body: updateExpiryBody(h, s.bc.now! + YEAR),
        }));

        // BEFORE R8-2 this returned the seller's address for a live name.
        expect((await ask(query())).bits, 'must not resolve to anyone').toBe(0);
        expect(await nameOwner(h), 'the stale entry is gone entirely').toBeNull();
    });

    it('and the former owner does NOT regain write access', async () => {
        const h = await registerToSeller();
        s.bc.now! += YEAR + GRACE + 1;
        await s.bc.sendMessage(internal({
            from: s.registrar, to: s.resolver, value: GRAM('0.1'),
            body: updateExpiryBody(h, s.bc.now! + YEAR),
        }));

        const r = await s.bc.sendMessage(internal({
            from: seller.address, to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET,
                record: walletRecordCell(seller.address) }),
        }));
        const tx: any = r.transactions.find((t: any) =>
            t.inMessage?.info?.dest?.toString() === s.resolver.toString());
        // 404 name-unknown, not 403: the entry no longer exists at all.
        expect(tx.description.computePhase.exitCode).toBe(404);
        expect((await ask(query())).bits).toBe(0);
    });

    it('a SyncNameOwner after the drop re-creates the name for the NEW holder', async () => {
        const h = await registerToSeller();
        s.bc.now! += YEAR + GRACE + 1;
        await s.bc.sendMessage(internal({
            from: s.registrar, to: s.resolver, value: GRAM('0.1'),
            body: updateExpiryBody(h, s.bc.now! + YEAR),
        }));
        // the registrar's authoritative issuance message
        await s.bc.sendMessage(internal({
            from: s.registrar, to: s.resolver, value: GRAM('0.1'),
            body: syncOwnerBody(h, buyer.address, s.bc.now! + YEAR),
        }));

        expect((await nameOwner(h))?.toString()).toBe(buyer.address.toString());
        // no records carried over from the seller
        expect((await ask(query())).bits).toBeGreaterThan(0);
        expect((await ask(query())).addr).toBeNull();

        // and the buyer can now set their own
        await buyer.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET,
                record: walletRecordCell(buyer.address) }) });
        expect((await ask(query())).addr?.toString()).toBe(buyer.address.toString());
    });

    it('a LIVE name still renews normally, keeping owner and records', async () => {
        const h = await registerToSeller();
        s.bc.now! += 1000;                                   // still live
        await s.bc.sendMessage(internal({
            from: s.registrar, to: s.resolver, value: GRAM('0.1'),
            body: updateExpiryBody(h, s.bc.now! + 2 * YEAR),
        }));
        expect((await nameOwner(h))?.toString()).toBe(seller.address.toString());
        expect((await ask(query())).addr?.toString()).toBe(seller.address.toString());
    });

    it('a name INSIDE grace still renews normally — grace is the point of grace', async () => {
        const h = await registerToSeller();
        s.bc.now! += YEAR + 100;                             // lapsed, within grace
        await s.bc.sendMessage(internal({
            from: s.registrar, to: s.resolver, value: GRAM('0.1'),
            body: updateExpiryBody(h, s.bc.now! + YEAR),
        }));
        expect((await nameOwner(h))?.toString()).toBe(seller.address.toString());
        expect((await ask(query())).addr?.toString()).toBe(seller.address.toString());
    });
});

describe('R8-3 · the confusable pair dns.ton.org names is blocked on chain', () => {
    it('😗 😙 😚 are refused; 😘 is registrable', async () => {
        const { normalizeEmojiName } = await import('../wrappers/normalization');
        for (const e of ['\u{1F617}', '\u{1F619}', '\u{1F61A}']) {
            const r: any = normalizeEmojiName(e + e);
            expect(r.ok, `${e} must be blocked`).toBe(false);
            expect(r.reason).toBe('confusable_variant');
        }
        expect((normalizeEmojiName('\u{1F618}\u{1F618}') as any).ok).toBe(true);
    });
});
