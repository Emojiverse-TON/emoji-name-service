import { announceMinterBody } from '../wrappers/EmojiNft';
// R9PricePins.spec.ts — R9-4. THE CONSTANTS THAT DECIDE WHAT INVENTORY IS WORTH,
// PINNED AGAINST THE SHIPPED BYTECODE.
//
// ============================================================================
// WHY THIS SUITE EXISTS
// ============================================================================
// `MIN_AUCTION_START_BID` was moved from 300 GRAM to 150. An audit of the change
// asked the only question that matters about a constant with no setter — *what
// stops the next edit being wrong?* — and the answer was **nothing**:
//
//     contract -> 1 GRAM, wrapper left at 150   ->  1 test fails
//     contract AND wrapper -> 1 GRAM            ->  747/747 GREEN
//
// The two boundary tests in RedTeam derive the boundary from the WRAPPER
// constant, so they prove only that the contract agrees with the wrapper. Editing
// both together — which is exactly how 300 -> 150 was done, and how any future
// edit will be done — ships a 1 GRAM reserve on the most valuable inventory in
// the system with a fully green suite.
//
// The contract's own comment says the floor is "immutable, so no future admin can
// quietly dump the singles inventory". That property was documented, not tested.
//
// A fat-fingered zero here is not a bug that surfaces later. Singles are Mythic:
// 50 GRAM/yr renewal, 1,000 GRAM permanence. The whole class clears at the wrong
// price on launch day, once, irreversibly.
//
// So: LITERALS, on purpose. This is the one place in the suite where a magic
// number is correct, because the magic number IS the thing under test. Changing
// the reserve should require changing this file, deliberately.

import { describe, it, expect, beforeEach } from 'vitest';
import { toNano } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, exitOf, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, startAuctionBody, placeBidBody, signAttestationV2,
    setNftCollectionBody, addResolverBody,
    MIN_AUCTION_START_BID, DEFAULT_PRICES, RENEWAL_PRICES, DEFAULT_PERMANENT_PRICE, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';

const ERR_BID_TOO_LOW = 432;

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

/** Ask the CHAIN to open a lot at `startBid`. Returns the registrar's exit code. */
async function startAt(startBid: bigint, name = '🦊'): Promise<number> {
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    const res = await s.admin.send({ to: s.registrar, value: GRAM('1'),
        body: startAuctionBody({
            nameHash, emojiCount: 1, numYears: 1, startBid, duration: 86400, name, content,
            signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
    return exitOf(res, s.registrar)!;
}

beforeEach(async () => {
    s = await deployStack({ fund: '200' });
    alice = await s.bc.treasury('alice');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
});

// ===========================================================================
// THE FLOOR, AGAINST A LITERAL
// ===========================================================================
describe('the singles auction reserve is exactly 150 GRAM', () => {
    it('the wrapper mirror is 150 GRAM', () => {
        expect(MIN_AUCTION_START_BID).toBe(toNano('150'));
    });

    it('ON CHAIN: 150 GRAM minus one nanoton is refused', async () => {
        expect(await startAt(toNano('150') - 1n)).toBe(ERR_BID_TOO_LOW);
    });

    it('ON CHAIN: exactly 150 GRAM is accepted — the boundary is inclusive', async () => {
        expect(await startAt(toNano('150'))).toBe(0);
    });

    it('ON CHAIN: 149 GRAM is refused, 151 accepted — the floor is where it is claimed', async () => {
        expect(await startAt(toNano('149'))).toBe(ERR_BID_TOO_LOW);
        expect(await startAt(toNano('151'), '🦝')).toBe(0);
    });

    it('a floor-priced lot behaves: the +5% raise at 150 is exactly 157.5, no truncation', async () => {
        const nameHash = regNameHash('🦔');
        const content = uriSuffixCell('🦔');
        await s.admin.send({ to: s.registrar, value: GRAM('1'),
            body: startAuctionBody({ nameHash, emojiCount: 1, numYears: 1,
                startBid: toNano('150'), duration: 86400, name: '🦔', content,
                signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        await alice.send({ to: s.registrar, value: toNano('150'), body: placeBidBody(nameHash) });
        const next = await s.bc.runGetMethod(s.registrar, 'minNextBid', [{ type: 'int', value: nameHash } as any]);
        // Every raise test in the suite measures 300 -> 315. The boundary that now
        // matters is 150 -> 157.5, and it was exercised nowhere.
        expect(next.stackReader.readBigNumber()).toBe(toNano('157.5'));
    });
});

// ===========================================================================
// THE REST OF THE PRICE TABLE, SO ONE EDIT CANNOT MOVE IT SILENTLY
// ===========================================================================
describe('the launch price table is what the docs and the front end publish', () => {
    it('first-year prices', () => {
        expect(DEFAULT_PRICES.p2).toBe(toNano('20'));      // Legendary
        expect(DEFAULT_PRICES.p3).toBe(toNano('15'));      // Epic
        expect(DEFAULT_PRICES.p4).toBe(toNano('5'));       // Rare
        expect(DEFAULT_PRICES.p5).toBe(toNano('3'));       // Uncommon
        expect(DEFAULT_PRICES.p67).toBe(toNano('1.5'));    // Common
    });

    it('renewal prices — IMMUTABLE on chain, no setter exists', () => {
        expect(RENEWAL_PRICES[1]).toBe(toNano('50'));      // Mythic
        expect(RENEWAL_PRICES[2]).toBe(toNano('10'));
        expect(RENEWAL_PRICES[3]).toBe(toNano('7.5'));
        expect(RENEWAL_PRICES[4]).toBe(toNano('3'));
        expect(RENEWAL_PRICES[5]).toBe(toNano('1.5'));
        expect(RENEWAL_PRICES[6]).toBe(toNano('0.75'));
        expect(RENEWAL_PRICES[7]).toBe(toNano('0.75'));
    });

    it('the permanence default', () => {
        expect(DEFAULT_PERMANENT_PRICE).toBe(toNano('1000'));
    });

    // NOT a defect — an economics fact worth being unable to change by accident.
    // The reserve (150) now sits BELOW the permanence floor (250). No code path
    // compares them; `PERMANENT_PRICE_FLOOR` is referenced once, as a
    // `SetPermanentPrice` bound. What moved is the minimum lifetime revenue on a
    // perpetual single: 550 -> 400 GRAM at the permanence floor.
    it('reserve is below the permanence floor, and that is a choice, not a bug', () => {
        expect(MIN_AUCTION_START_BID).toBeLessThan(toNano('250'));
        expect(MIN_AUCTION_START_BID + toNano('250')).toBe(toNano('400'));
    });
});
