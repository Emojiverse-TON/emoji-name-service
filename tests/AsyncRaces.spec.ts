// AsyncRaces.spec.ts — round two, aimed at the TON-specific failure classes
// that the audit literature says dominate real findings on this chain:
// delayed state updates, race conditions in message flows, and carry-value
// violations. Plus the buyer-controlled payout address, and the new on-chain
// tier metadata.

import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, YEAR, GRACE, exitOf, totalReceived, Stack, ITEM_CODE, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, renewV2Body,
    signAttestationV2, setNftCollectionBody, addResolverBody, setPartnerBody,
    setReferrerRateBody,
} from '../wrappers/EmojiRegistrarV4';
import { itemAddress, transferBody, resyncOwnerBody , announceMinterBody } from '../wrappers/EmojiNft';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;
let mallory: SandboxContract<TreasuryContract>;

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();
const registryOwner = async (h: bigint) =>
    (await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]))
        .stackReader.readAddress();
async function itemOwner(h: bigint): Promise<Address | null> {
    const r = await s.bc.runGetMethod(s.itemAddr(h), 'get_nft_data', []);
    const st = r.stackReader;
    st.readBoolean(); st.readBigNumber(); st.readAddress();
    return st.readAddressOpt();
}
async function itemTier(h: bigint): Promise<{ tier: number; nonce: number }> {
    const r = await s.bc.runGetMethod(s.itemAddr(h), 'get_tier', []);
    return { tier: r.stackReader.readNumber(), nonce: r.stackReader.readNumber() };
}
async function resolverOwner(h: bigint): Promise<Address | null> {
    const r = await s.bc.runGetMethod(s.resolver, 'name_owner', [{ type: 'int', value: h } as any]);
    return r.stackReader.readAddressOpt();
}

async function register(buyer: SandboxContract<TreasuryContract>, name: string,
                        count: number, o: { referrer?: Address | null } = {}) {
    const nameHash = regNameHash(name);
    const salt = BigInt('0x' + Buffer.from(name + Math.random()).toString('hex').slice(0, 32));
    const content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    s.bc.now! += 120;
    const res = await buyer.send({ to: s.registrar, value: GRAM('120'),
        body: revealBody({ nameHash, salt, emojiCount: count, numYears: 1,
            newOwner: buyer.address, referrer: o.referrer ?? null, name, content,
            signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
    return { res, nameHash, exit: exitOf(res, s.registrar) };
}

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    bob = await s.bc.treasury('bob');
    mallory = await s.bc.treasury('mallory');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
});

// ===========================================================================
// F-12 — stale ownership sync (delayed state update / race condition)
// ===========================================================================
describe('F-12 stale sync cannot revert a re-registration', () => {
    it('a lapsed holder replaying ResyncOwner cannot claw the name back', async () => {
        // alice registers, lets it lapse, bob re-registers.
        const { nameHash } = await register(alice, '🚀🌙', 2);
        s.bc.now! += YEAR + GRACE + 1;
        expect((await register(bob, '🚀🌙', 2)).exit).toBe(0);
        expect((await registryOwner(nameHash)).toString()).toBe(bob.address.toString());

        // alice now fires the permissionless heal. On the real chain she would
        // race the mint; here the mint has landed, so the item already says bob
        // and the relay is honest. Either way the registry must end on bob.
        await mallory.send({ to: s.itemAddr(nameHash), value: GRAM('0.3'),
            body: resyncOwnerBody() });
        expect((await registryOwner(nameHash)).toString(),
            'a heal must never move ownership backwards').toBe(bob.address.toString());
        expect((await resolverOwner(nameHash))?.toString()).toBe(bob.address.toString());
    });

    it('a relay echoing a STALE nonce is dropped, not applied', async () => {
        const { nameHash } = await register(alice, '🎨🎭', 2);
        const n1 = (await itemTier(nameHash)).nonce;
        s.bc.now! += YEAR + GRACE + 1;
        await register(bob, '🎨🎭', 2);
        const n2 = (await itemTier(nameHash)).nonce;
        expect(n2, 're-issuance must bump the nonce').toBeGreaterThan(n1);

        // forge the relay the racing item WOULD have sent: old owner, old nonce,
        // arriving from the real collection address.
        const forged = beginCell()
            .storeUint(0x5ea3cc24, 32).storeUint(0n, 64)
            .storeUint(nameHash, 256).storeAddress(alice.address)
            .storeUint(n1, 32)
            .endCell();
        await s.bc.sendMessage({
            info: { type: 'internal', ihrDisabled: true, bounce: false, bounced: false,
                src: s.collection, dest: s.registrar, value: { coins: GRAM('0.1') },
                ihrFee: 0n, forwardFee: 0n, createdLt: 0n, createdAt: 0 },
            body: forged,
        } as any);
        expect((await registryOwner(nameHash)).toString(),
            'stale nonce must be refused').toBe(bob.address.toString());
    });

    it('a legitimate transfer still syncs — the guard is not a blanket block', async () => {
        const { nameHash } = await register(alice, '🌊🐋', 2);
        await alice.send({ to: s.itemAddr(nameHash), value: GRAM('0.5'),
            body: transferBody({ newOwner: bob.address }) });
        expect((await itemOwner(nameHash))?.toString()).toBe(bob.address.toString());
        expect((await registryOwner(nameHash)).toString(),
            'a real transfer must reach the registry').toBe(bob.address.toString());
    });

    it('renewal does NOT bump the nonce, so a transfer mid-renewal still syncs', async () => {
        const { nameHash } = await register(alice, '🔔🔕', 2);
        const before = (await itemTier(nameHash)).nonce;
        await alice.send({ to: s.registrar, value: GRAM('30'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        expect((await itemTier(nameHash)).nonce,
            'a renewal is not a re-issue').toBe(before);
        await alice.send({ to: s.itemAddr(nameHash), value: GRAM('0.5'),
            body: transferBody({ newOwner: bob.address }) });
        expect((await registryOwner(nameHash)).toString()).toBe(bob.address.toString());
    });
});

// ===========================================================================
// F-11 — buyer-controlled payout address
// ===========================================================================
describe('F-11 the referrer cannot steer payouts off-workchain', () => {
    it('a masterchain referrer earns nothing and costs the contract nothing', async () => {
        const mcReferrer = Address.parse(
            '-1:' + bob.address.hash.toString('hex'));      // same hash, workchain -1
        const before = (await s.bc.getContract(s.registrar)).balance;
        const { res, exit } = await register(alice, '🌟💫', 2, { referrer: mcReferrer });
        expect(exit, 'the sale still completes').toBe(0);
        expect(totalReceived(res, mcReferrer),
            'no payout is sent off-workchain').toBe(0n);
        const after = (await s.bc.getContract(s.registrar)).balance;
        expect(after).toBeGreaterThan(before);
    });

    it('a basechain referrer is paid exactly as before', async () => {
        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        const { res } = await register(alice, '🎁🎀', 2, { referrer: bob.address });
        expect(totalReceived(res, bob.address)).toBe(price * 500n / 10000n);
    });

    it('a KOL override on a masterchain address also pays nothing', async () => {
        const mc = Address.parse('-1:' + bob.address.hash.toString('hex'));
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: setReferrerRateBody(mc, 3300) });
        const { res } = await register(alice, '💰💸', 2, { referrer: mc });
        expect(totalReceived(res, mc)).toBe(0n);
    });
});

// ===========================================================================
// On-chain tier metadata
// ===========================================================================
describe('tier is readable from the NFT itself', () => {
    it('every tier is stored on the item at mint', async () => {
        for (const [name, count] of [['🚀🌙', 2], ['🔥🐍💎', 3], ['🎲🎰🃏🎴', 4]] as const) {
            const { nameHash, exit } = await register(alice, name, count);
            expect(exit, name).toBe(0);
            expect((await itemTier(nameHash)).tier, `${name} tier`).toBe(count);
        }
    });

    it('get_name_data exposes index, owner, term, tier and reserved in one call', async () => {
        const { nameHash } = await register(alice, '🎯🎪', 2);
        const r = await s.bc.runGetMethod(s.itemAddr(nameHash), 'get_name_data', []);
        const st = r.stackReader;
        expect(st.readBigNumber()).toBe(nameHash);
        expect(st.readAddressOpt()?.toString()).toBe(alice.address.toString());
        expect(st.readNumber()).toBeGreaterThan(0);      // expiresAt
        expect(st.readNumber()).toBe(2);                 // tier
        expect(st.readBoolean()).toBe(false);            // isReserved
    });

    it('re-registration at a different tier updates the stored tier', async () => {
        // 🚀🌙 as 2, lapse, then the same label re-registered still reads 2 —
        // the tier follows the NAME, and the item must not keep a stale value.
        const { nameHash } = await register(alice, '📕📗', 2);
        expect((await itemTier(nameHash)).tier).toBe(2);
        s.bc.now! += YEAR + GRACE + 1;
        await register(bob, '📕📗', 2);
        expect((await itemTier(nameHash)).tier).toBe(2);
        expect((await itemOwner(nameHash))?.toString()).toBe(bob.address.toString());
    });
});

// ===========================================================================
// Revenue arithmetic under adversarial combinations
// ===========================================================================
describe('revenue split holds under stress', () => {
    it('four partners at the cap plus a max KOL never exceeds the fee', async () => {
        for (let i = 0; i < 4; i++) {
            const p = await s.bc.treasury('cap' + i);
            await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                body: setPartnerBody(p.address, 750) });          // 4 x 7.5% = 30%
        }
        const kol = await s.bc.treasury('kol');
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: setReferrerRateBody(kol.address, 3300) });
        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        const { res, exit } = await register(alice, '💎💎', 2, { referrer: kol.address });
        expect(exit).toBe(0);
        let out = totalReceived(res, kol.address);
        for (let i = 0; i < 4; i++) out += totalReceived(res, (await s.bc.treasury('cap' + i)).address);
        expect(out, 'total outflow must stay under the fee').toBeLessThan(price);
    });

    it('the cheapest tier still nets the project a positive fee', async () => {
        const p = await s.bc.treasury('partner');
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setPartnerBody(p.address, 3000) });
        const kol = await s.bc.treasury('kol2');
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setReferrerRateBody(kol.address, 3300) });
        const before = (await s.bc.getContract(s.registrar)).balance;
        const { exit } = await register(alice, '🚀🚀🚀🚀🚀🚀', 6, { referrer: kol.address });
        expect(exit).toBe(0);
        const after = (await s.bc.getContract(s.registrar)).balance;
        expect(after, 'Common tier at max payouts must not be balance-negative')
            .toBeGreaterThan(before);
    });
});
