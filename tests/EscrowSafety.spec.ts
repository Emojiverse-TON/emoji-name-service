// EscrowSafety.spec.ts — F-5, the failure mode that only shows up when the
// contract is short of funds at settle time.
//
// Auction bids sit in the same balance as fee revenue. Before the fix, admin
// could withdraw the lot, and the winner would then pay the hammer price and
// receive a registry record with NO NFT minted and NO resolver sync, because
// those sends are funded from contract balance.
//
// These tests pin the guard AND the consequence.

import { describe, it, expect, beforeEach } from 'vitest';
import { Address } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, exitOf, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, startAuctionBody, placeBidBody, settleAuctionBody,
    withdrawFeesBody, signAttestationV2, setNftCollectionBody, addResolverBody,
    commitBody, commitmentHash, revealBody, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';
import { itemAddress , announceMinterBody } from '../wrappers/EmojiNft';

const ERR_WITHDRAW_EXCEEDS_FREE = 449;

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();

async function startLot(name: string, count: number, startBid = GRAM('300')) {
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    const res = await s.admin.send({ to: s.registrar, value: GRAM('1'),
        body: startAuctionBody({ nameHash, emojiCount: count, numYears: 1,
            startBid, duration: 86400, name, content,
            signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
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

describe('F-5 escrow safety', () => {
    it('freeBalance() excludes live bids, so ops can see what is actually theirs', async () => {
        await register(alice, '🚀🌙', 2);                       // some real fee revenue
        const freeBefore = await num(s.registrar, 'freeBalance');
        const escrowBefore = await num(s.registrar, 'totalEscrowedBids');
        expect(escrowBefore).toBe(0n);

        const { nameHash } = await startLot('🔥🐍💎', 3);
        await alice.send({ to: s.registrar, value: GRAM('500'), body: placeBidBody(nameHash) });

        expect(await num(s.registrar, 'totalEscrowedBids')).toBe(GRAM('500'));
        const freeAfter = await num(s.registrar, 'freeBalance');
        // the 500 GRAM raised the balance but NOT the withdrawable amount
        expect(freeAfter).toBeLessThan(freeBefore + GRAM('500'));
    });

    it('a withdrawal that would dip into escrow is refused', async () => {
        await register(alice, '🌟💫', 2);
        const { nameHash } = await startLot('🎨🎭🎪', 3);
        await alice.send({ to: s.registrar, value: GRAM('500'), body: placeBidBody(nameHash) });

        const bal = (await s.bc.getContract(s.registrar)).balance;
        const greedy = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: withdrawFeesBody(bal, s.admin.address) });
        expect(exitOf(greedy, s.registrar)).toBe(ERR_WITHDRAW_EXCEEDS_FREE);
    });

    it('withdrawing exactly freeBalance() leaves settle fully funded — NFT mints, resolver syncs', async () => {
        await register(alice, '📕📗', 2);
        const name = '💎💎💎';
        const { nameHash } = await startLot(name, 3);
        await bob.send({ to: s.registrar, value: GRAM('500'), body: placeBidBody(nameHash) });

        // admin sweeps everything they are entitled to, mid-auction
        const free = await num(s.registrar, 'freeBalance');
        const sweep = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: withdrawFeesBody(free, s.admin.address) });
        expect(exitOf(sweep, s.registrar)).toBe(0);

        s.bc.now! += 86400 + 3600 + 10;
        const settle = await alice.send({ to: s.registrar, value: GRAM('0.05'),
            body: settleAuctionBody(nameHash) });
        expect(exitOf(settle, s.registrar)).toBe(0);

        // the winner must actually receive the name everywhere, not just in the registry
        const owner = await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: nameHash } as any]);
        expect(owner.stackReader.readAddress().toString()).toBe(bob.address.toString());

        const item = itemAddress(
            (await import('./_fixture')).ITEM_CODE(), nameHash, s.collection);
        const itemState = await s.bc.getContract(item);
        expect(itemState.accountState?.type, 'the NFT item must be deployed').toBe('active');

        const resolved = await s.bc.runGetMethod(s.resolver, 'name_owner',
            [{ type: 'int', value: nameHash } as any]);
        expect(resolved.stackReader.readAddressOpt()?.toString(),
            'the resolver must have been synced').toBe(bob.address.toString());
    });

    it('escrow across TWO concurrent lots is counted together', async () => {
        const a = await startLot('🐙🐙', 2);
        const b = await startLot('🦑🦑', 2);
        await alice.send({ to: s.registrar, value: GRAM('300'), body: placeBidBody(a.nameHash) });
        await bob.send({ to: s.registrar, value: GRAM('400'), body: placeBidBody(b.nameHash) });
        expect(await num(s.registrar, 'totalEscrowedBids')).toBe(GRAM('700'));
    });

    it('settling a lot releases its escrow from the accounting', async () => {
        const { nameHash } = await startLot('🎯🎯', 2);
        await alice.send({ to: s.registrar, value: GRAM('300'), body: placeBidBody(nameHash) });
        expect(await num(s.registrar, 'totalEscrowedBids')).toBe(GRAM('300'));

        s.bc.now! += 86400 + 3600 + 10;
        await bob.send({ to: s.registrar, value: GRAM('0.05'), body: settleAuctionBody(nameHash) });
        expect(await num(s.registrar, 'totalEscrowedBids'),
            'a settled hammer price is revenue, not escrow').toBe(0n);
    });

    it('an outbid refund is still exact after a maximal withdrawal', async () => {
        const { nameHash } = await startLot('🎲🎲', 2);
        await alice.send({ to: s.registrar, value: GRAM('300'), body: placeBidBody(nameHash) });
        const free = await num(s.registrar, 'freeBalance');
        if (free > 0n) {
            await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                body: withdrawFeesBody(free, s.admin.address) });
        }
        const { totalReceived } = await import('./_fixture');
        const out = await bob.send({ to: s.registrar, value: GRAM('400'), body: placeBidBody(nameHash) });
        expect(totalReceived(out, alice.address),
            'the outbid bidder is made whole regardless of admin activity').toBe(GRAM('300'));
    });
});
