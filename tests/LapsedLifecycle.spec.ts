// LapsedLifecycle.spec.ts — what happens to a name after grace, end to end.
//
// The two tiers behave differently ON PURPOSE and it is worth pinning both:
//
//   2–7 emoji   self-heal. Anyone may re-register post-grace; that reassigns the
//               NFT and wipes the resolver in one flow. No admin involvement.
//   singles     return to the LOCKED POOL. The public can never claim one — not
//               at launch, not after a lapse — so the only doors back are an
//               admin auction drop or AdminMint. Nothing re-lists automatically;
//               TON has no timers.
//
// Also pins F-10: the registrar frees a name at `now >= expiresAt + GRACE`, and
// the NFT item must use the SAME boundary. A mismatch of one second desyncs the
// registry from the NFT.

import { describe, it, expect, beforeEach } from 'vitest';
import { Address } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
// R10-1: paid handlers now REFUND rather than throw on rejection (a throw keeps
// the payment when the sender's wallet strips the bounce flag), so the reason
// travels in the RejectedRefund body. `exitOrRefusal` reports whichever
// mechanism the contract used, keeping assertions about WHAT was refused.
import { deployStack, GRAM, YEAR, GRACE, exitOrRefusal as exitOf, Stack, ITEM_CODE, sigUntil, ADMIN_PATH_VALUE } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody,
    adminMintBody, renewV2Body, signAttestationV2,
    setNftCollectionBody, addResolverBody, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';
import { itemAddress , announceMinterBody } from '../wrappers/EmojiNft';

const ERR_SINGLE_LOCKED = 427, ERR_NAME_TAKEN = 405, ERR_NAME_UNAVAILABLE = 434;

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;
let carol: SandboxContract<TreasuryContract>;

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();
const bool = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBoolean();
const registryOwner = async (h: bigint) =>
    (await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]))
        .stackReader.readAddress();
/** owner as the NFT itself reports it (TEP-62 get_nft_data) */
async function itemOwner(h: bigint): Promise<Address | null> {
    const r = await s.bc.runGetMethod(s.itemAddr(h), 'get_nft_data', []);
    const st = r.stackReader;
    st.readBoolean(); st.readBigNumber(); st.readAddress();      // init, index, collection
    return st.readAddressOpt();
}
async function resolverOwner(h: bigint): Promise<Address | null> {
    const r = await s.bc.runGetMethod(s.resolver, 'name_owner', [{ type: 'int', value: h } as any]);
    return r.stackReader.readAddressOpt();
}

async function register(buyer: SandboxContract<TreasuryContract>, name: string, count: number, years = 1) {
    const nameHash = regNameHash(name);
    const salt = BigInt('0x' + Buffer.from(name + Math.random()).toString('hex').slice(0, 32));
    const content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    s.bc.now! += 120;
    const res = await buyer.send({ to: s.registrar, value: GRAM('120'),
        body: revealBody({ nameHash, salt, emojiCount: count, numYears: years,
            newOwner: buyer.address, name, content,
            signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
    return { nameHash, exit: exitOf(res, s.registrar) };
}

async function auctionOff(name: string, count: number, winner: SandboxContract<TreasuryContract>,
                          bid = GRAM('300')) {
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    const start = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
        body: startAuctionBody({ nameHash, emojiCount: count, numYears: 1,
            startBid: GRAM('300'), duration: 86400, name, content,
            signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
    if (exitOf(start, s.registrar) !== 0) return { nameHash, exit: exitOf(start, s.registrar) };
    await winner.send({ to: s.registrar, value: bid, body: placeBidBody(nameHash) });
    s.bc.now! += 86400 + 3600 + 10;
    const settle = await carol.send({ to: s.registrar, value: GRAM('0.05'),
        body: settleAuctionBody(nameHash) });
    return { nameHash, exit: exitOf(settle, s.registrar) };
}

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    bob = await s.bc.treasury('bob');
    carol = await s.bc.treasury('carol');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
});

// ===========================================================================
// SINGLES — back to the locked pool, auction or AdminMint only
// ===========================================================================
describe('a lapsed SINGLE returns to the auctionable pool', () => {
    it('the public can never claim it, before or after a lapse', async () => {
        const { nameHash, exit } = await auctionOff('🦁', 1, alice);
        expect(exit).toBe(0);
        expect((await registryOwner(nameHash)).toString()).toBe(alice.address.toString());

        // fresh: locked
        expect((await register(bob, '🐯', 1)).exit).toBe(ERR_SINGLE_LOCKED);

        s.bc.now! += YEAR + GRACE + 1;                    // alice lets it lapse
        expect(await bool(s.registrar, 'isAvailable', [nameHash])).toBe(true);

        // lapsed: STILL locked — tier does not change when a name expires
        expect((await register(bob, '🦁', 1)).exit).toBe(ERR_SINGLE_LOCKED);
    });

    it('admin can re-auction it, and the new winner gets it everywhere', async () => {
        const { nameHash } = await auctionOff('🐻', 1, alice);
        s.bc.now! += YEAR + GRACE + 1;

        const relist = await auctionOff('🐻', 1, bob, GRAM('450'));
        expect(relist.exit, 'a lapsed single must be re-listable').toBe(0);

        expect((await registryOwner(nameHash)).toString()).toBe(bob.address.toString());
        expect((await itemOwner(nameHash))?.toString(),
            'the NFT must reassign to the new winner').toBe(bob.address.toString());
        expect((await resolverOwner(nameHash))?.toString(),
            'the resolver must rebind').toBe(bob.address.toString());
    });

    it('AdminMint is the other door back', async () => {
        const { nameHash } = await auctionOff('🐨', 1, alice);
        s.bc.now! += YEAR + GRACE + 1;

        const name = '🐨', content = uriSuffixCell(name);
        const r = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: adminMintBody({ nameHash, emojiCount: 1, numYears: 1, owner: bob.address,
                name, content, signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
        expect(exitOf(r, s.registrar)).toBe(0);
        expect((await registryOwner(nameHash)).toString()).toBe(bob.address.toString());
    });

    it('INSIDE grace it is still the holder\'s — not re-listable, and renewable', async () => {
        const { nameHash } = await auctionOff('🦊', 1, alice);
        s.bc.now! += YEAR + 100;                          // expired, still in grace

        const early = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: startAuctionBody({ nameHash, emojiCount: 1, numYears: 1,
                startBid: GRAM('300'), duration: 86400, name: '🦊', content: uriSuffixCell('🦊'),
                signature: signAttestationV2(nameHash, 1, uriSuffixCell('🦊'), s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        expect(exitOf(early, s.registrar), 'grace belongs to the holder').toBe(ERR_NAME_UNAVAILABLE);

        const renew = await alice.send({ to: s.registrar, value: GRAM('60'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        expect(exitOf(renew, s.registrar), 'the renewal right survives into grace').toBe(0);
    });

    it('a lapsed single with an unbid lot can be cancelled and re-listed at a new floor', async () => {
        const { nameHash } = await auctionOff('🐼', 1, alice);
        s.bc.now! += YEAR + GRACE + 1;
        const name = '🐼', content = uriSuffixCell(name);
        const sig = signAttestationV2(nameHash, 1, content, s.signer.secretKey, sigUntil(), s.registrar,
                                      s.admin.address, 0n, ATT_PURPOSE.startAuction);   // R14-1

        await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: startAuctionBody({ nameHash, emojiCount: 1, numYears: 1,
                startBid: GRAM('300'), duration: 86400, name, content, signature: sig }) });
        expect(exitOf(await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: cancelAuctionBody(nameHash) }), s.registrar)).toBe(0);
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('1'),
            body: startAuctionBody({ nameHash, emojiCount: 1, numYears: 1,
                startBid: GRAM('900'), duration: 86400, name, content, signature: sig }) }),
            s.registrar), 're-list at a higher floor').toBe(0);
    });

    it('a PERMANENT single never returns to the pool at all', async () => {
        const nameHash = regNameHash('👑'), content = uriSuffixCell('👑');
        await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: adminMintBody({ nameHash, emojiCount: 1, numYears: 0, owner: alice.address,
                name: '👑', content, signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
        s.bc.now! += YEAR * 50;
        expect(await bool(s.registrar, 'isAvailable', [nameHash])).toBe(false);
        const r = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: startAuctionBody({ nameHash, emojiCount: 1, numYears: 1,
                startBid: GRAM('300'), duration: 86400, name: '👑', content,
                signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        expect(exitOf(r, s.registrar)).toBe(ERR_NAME_UNAVAILABLE);
    });
});

// ===========================================================================
// 2–7 EMOJI — self-healing, no admin needed
// ===========================================================================
describe('a lapsed MULTI-emoji name returns to public registration', () => {
    it('anyone may re-register it, and every layer follows the new owner', async () => {
        const { nameHash } = await register(alice, '🚀🌙', 2);
        expect((await itemOwner(nameHash))?.toString()).toBe(alice.address.toString());

        s.bc.now! += YEAR + GRACE + 1;
        expect(await bool(s.registrar, 'isAvailable', [nameHash])).toBe(true);

        const { exit } = await register(bob, '🚀🌙', 2);
        expect(exit, 'post-grace re-registration is permissionless').toBe(0);
        expect((await registryOwner(nameHash)).toString()).toBe(bob.address.toString());
        expect((await itemOwner(nameHash))?.toString(),
            'the NFT reassigns without admin').toBe(bob.address.toString());
        expect((await resolverOwner(nameHash))?.toString()).toBe(bob.address.toString());
    });

    it('inside grace it belongs to the holder', async () => {
        const { nameHash } = await register(alice, '🎨🎭', 2);
        s.bc.now! += YEAR + 100;
        expect((await register(bob, '🎨🎭', 2)).exit).toBe(ERR_NAME_TAKEN);
        expect(exitOf(await bob.send({ to: s.registrar, value: GRAM('30'),
            body: renewV2Body({ nameHash, numYears: 1 }) }), s.registrar),
            'anyone may renew it FOR the holder').toBe(0);
    });

    it('a re-registered name starts a fresh term from now, not from the old expiry', async () => {
        const { nameHash } = await register(alice, '🌊🐋', 2);
        s.bc.now! += YEAR + GRACE + 1;
        await register(bob, '🌊🐋', 2);
        const exp = await num(s.registrar, 'expiryOf', [nameHash]);
        expect(exp).toBe(BigInt(s.bc.now!) + BigInt(YEAR));
    });
});

// ===========================================================================
// F-10 — the grace boundary must be identical in registrar and NFT item
// ===========================================================================
describe('F-10 grace boundary is consistent across contracts', () => {
    // The generic register() helper burns 120s between commit and reveal. That is
    // fine everywhere else, but it makes a SECOND-precise boundary test
    // meaningless — the reveal lands 120s past the instant under test, by which
    // point both the old and the fixed boundary behave identically. These tests
    // therefore drive the clock explicitly: commit well before, then step to the
    // exact second and reveal there.
    async function revealAt(buyer: SandboxContract<TreasuryContract>, name: string,
                            count: number, instant: number) {
        const nameHash = regNameHash(name);
        const salt = BigInt('0x' + Buffer.from(name + Math.random()).toString('hex').slice(0, 32));
        const content = uriSuffixCell(name);
        s.bc.now! = instant - 300;                       // > commitMinDelay (60s)
        await buyer.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
        s.bc.now! = instant;                             // the second under test
        const res = await buyer.send({ to: s.registrar, value: GRAM('120'),
            body: revealBody({ nameHash, salt, emojiCount: count, numYears: 1,
                newOwner: buyer.address, name, content,
                signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
        return { nameHash, exit: exitOf(res, s.registrar) };
    }

    it('at exactly expiresAt + GRACE the registry AND the NFT both move', async () => {
        const { nameHash } = await register(alice, '💱💲', 2);
        const exp = Number(await num(s.registrar, 'expiryOf', [nameHash]));

        s.bc.now! = exp + GRACE;
        expect(await bool(s.registrar, 'isAvailable', [nameHash]),
            'registrar frees the name at >= expiry + grace').toBe(true);

        const { exit } = await revealAt(bob, '💱💲', 2, exp + GRACE);
        expect(exit, 're-registration must succeed in this exact second').toBe(0);
        expect((await registryOwner(nameHash)).toString()).toBe(bob.address.toString());
        // the assertion that actually catches F-10: with the old `<=` the item
        // would refuse to reassign here (411) and stay on alice.
        expect((await itemOwner(nameHash))?.toString(),
            'the NFT must reassign in the SAME second, not refuse with 411')
            .toBe(bob.address.toString());
    });

    it('one second earlier, nothing moves', async () => {
        const { nameHash } = await register(alice, '📕📗', 2);
        const exp = Number(await num(s.registrar, 'expiryOf', [nameHash]));

        s.bc.now! = exp + GRACE - 1;
        expect(await bool(s.registrar, 'isAvailable', [nameHash])).toBe(false);

        const { exit } = await revealAt(bob, '📕📗', 2, exp + GRACE - 1);
        expect(exit, 'still the holder\'s for one more second').toBe(ERR_NAME_TAKEN);
        expect((await itemOwner(nameHash))?.toString()).toBe(alice.address.toString());
    });
});
