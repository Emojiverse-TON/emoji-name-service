// R7SeizureChain.spec.ts — the full chain the audit's admin lens reported, run
// against the patched contracts.
//
// THE REPORTED CHAIN (critical, verbatim in intent):
//
//   1. The item's reassign guard is vacuous while the item is uninitialised, and
//      Mint accepts the collection admin. So the admin initialises the item for
//      ANY nameHash before it is ever sold, with expiresAt = 0xFFFFFFFF so no
//      later mint can reassign it, and syncNonce set to the value the registrar
//      will use — public via syncNonceOf(), and 1 for a virgin name.
//   2. Nothing is observable. isRegistered = 0, isAvailable = -1, so the front
//      end still lists the name as free. The buyer pays full price.
//   3. The registrar's Mint reaches the item, throws 411, and is dropped
//      SILENTLY — collection -> item is BounceMode.NoBounce, so the buyer's
//      transaction tree contains zero bounced messages.
//   4. The attacker fires the PERMISSIONLESS ResyncOwner on the item they own.
//      The item emits SyncOwner with the matching nonce, the collection
//      authenticates it as the genuine item for that index, and the registrar's
//      OwnerSynced handler accepts it — the F-12 nonce guard is not a defence
//      against an actor who chose the nonce.
//   5. Registry, resolver and NFT all end up naming the attacker. The buyer's
//      SetRecord is refused 403, their transfer 401, and isAvailable = 0 so they
//      cannot even re-buy. Reported cost: ~1.5 GRAM to take a 20.25 GRAM name.
//
// This file runs that chain end to end and asserts it is dead. Two independent
// fixes break it, and the test checks BOTH, because either one alone would leave
// the finding live if the other regressed:
//
//   R7-4  the admin cannot write 0xFFFFFFFF at step 1 (only the minter can).
//   R7-10 even from a legal expiry, the registrar's mint is authoritative at
//         step 3, so the item follows the sale and there is nothing to resync.
//
// The nonce observation itself stands and is NOT fixed here: syncNonceOf() is a
// public getter (added in V7-33 for monitoring) and Mint does let its sender
// choose the nonce. That only ever mattered as the last leg of this chain, and
// the chain is now broken two steps earlier — see the final test.
import { describe, it, expect } from 'vitest';
import { Address } from '@ton/core';
import { deployStack, GRAM, GRACE, YEAR, exitOf, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody,
} from '../wrappers/EmojiRegistrarV4';
import { mintBody, resyncOwnerBody , announceMinterBody } from '../wrappers/EmojiNft';
import { setRecordBody, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';

const ERR_EXPIRY_OUT_OF_RANGE = 408;
const PERMANENT_EXPIRY = 0xffffffff;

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

async function register(name: string, salt: bigint, who: any) {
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

const itemOwner = async (h: bigint) => {
    const r = await s.bc.runGetMethod(s.itemAddr(h), 'get_nft_data');
    r.stackReader.readBigNumber(); r.stackReader.readBigNumber(); r.stackReader.readAddress();
    const o = r.stackReader.readAddressOpt();
    return o ? o.toString() : null;
};
const registryOwner = async (h: bigint) =>
    (await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]))
        .stackReader.readAddress().toString();
const resolverOwner = async (h: bigint) => {
    const r = await s.bc.runGetMethod(s.resolver, 'name_owner', [{ type: 'int', value: h } as any]);
    const o = r.stackReader.readAddressOpt();
    return o ? o.toString() : null;
};

describe('R7 · the reported seizure chain, run against the patched contracts', () => {
    it('step 1 is refused: the admin cannot pin a virgin item to the permanent sentinel', async () => {
        await stack();
        const mallory = await s.bc.treasury('mallory');
        const name = '\u{1F680}\u{1F319}';
        const h = regNameHash(name);

        expect(Number(await num(s.registrar, 'isRegistered', [h]))).toBe(0);
        expect(Number(await num(s.registrar, 'syncNonceOf', [h]))).toBe(0);   // still public, still predictable

        const seize = await s.admin.send({
            to: s.collection, value: GRAM('1'),
            body: mintBody({
                nameHash: h, owner: mallory.address, expiresAt: PERMANENT_EXPIRY,
                isReserved: false, emojiCount: 2, syncNonce: 1,
                individualContent: uriSuffixCell(name),
            }),
        });
        expect(exitOf(seize, s.collection)).toBe(ERR_EXPIRY_OUT_OF_RANGE);
        expect(await itemOwner(h).catch(() => null)).toBeNull();
    });

    it('THE WHOLE CHAIN: even with a legal expiry, the buyer ends up with everything', async () => {
        await stack();
        const mallory = await s.bc.treasury('mallory');
        const bob = await s.bc.treasury('bob');
        const name = '\u{1F525}\u{1F40D}';
        const h = regNameHash(name);

        // step 1, using the best expiry the bound still allows
        const seize = await s.admin.send({
            to: s.collection, value: GRAM('1'),
            body: mintBody({
                nameHash: h, owner: mallory.address,
                expiresAt: s.bc.now! + 10 * YEAR,          // the maximum permitted
                isReserved: false, emojiCount: 2,
                syncNonce: 1,                               // the value the registrar will use
                individualContent: uriSuffixCell(name),
            }),
        });
        expect(exitOf(seize, s.collection)).toBe(0);
        expect(await itemOwner(h)).toBe(mallory.address.toString());

        // step 2: the name still looks free, and bob pays
        expect(Number(await num(s.registrar, 'isAvailable', [h]))).toBe(-1);
        const before = await bob.getBalance();
        const content = uriSuffixCell(name);
        await bob.send({ to: s.registrar, value: GRAM('0.1'),
                         body: commitBody(commitmentHash(h, 1n, bob.address)) });
        s.bc.now! += 120;
        const buy = await bob.send({
            to: s.registrar, value: GRAM('60'),
            body: revealBody({
                nameHash: h, salt: 1n, emojiCount: 2, numYears: 1, newOwner: bob.address, name, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, bob.address),
            }),
        });
        expect(exitOf(buy, s.registrar)).toBe(0);
        const paid = before - (await bob.getBalance());
        expect(paid).toBeGreaterThan(GRAM('20'));

        // step 3: the registrar's mint is AUTHORITATIVE now, so the item follows
        expect(exitOf(buy, s.itemAddr(h))).toBe(0);
        expect(await itemOwner(h)).toBe(bob.address.toString());
        expect(await registryOwner(h)).toBe(bob.address.toString());
        expect(await resolverOwner(h)).toBe(bob.address.toString());

        // step 4: the attacker no longer owns the item, so ResyncOwner can only
        // ever re-assert BOB. It is a heal op again, not a theft primitive.
        const resync = await mallory.send({ to: s.itemAddr(h), value: GRAM('0.5'), body: resyncOwnerBody() });
        expect(exitOf(resync, s.itemAddr(h))).toBe(0);
        expect(await registryOwner(h)).toBe(bob.address.toString());
        expect(await resolverOwner(h)).toBe(bob.address.toString());
        expect(await itemOwner(h)).toBe(bob.address.toString());

        // step 5: bob has full control of what he paid for
        expect(exitOf(await bob.send({
            to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET,
                                  record: (await import('@ton/core')).beginCell().storeAddress(bob.address).endCell() }),
        }), s.resolver)).toBe(0);
    });

    it('the nonce is still public and still chooseable — it was never the load-bearing part', async () => {
        await stack();
        const mallory = await s.bc.treasury('mallory');
        const alice = await s.bc.treasury('alice');
        const name = '\u{1F48E}\u{1F31F}';

        const a = await register(name, 3n, alice);
        expect(a.exit).toBe(0);
        const nonce = Number(await num(s.registrar, 'syncNonceOf', [a.h]));
        expect(nonce).toBeGreaterThan(0);        // readable by anyone, as designed for monitoring

        // knowing it buys nothing: seizing the item is what the chain needed, and
        // a live name cannot be reassigned by the admin at all
        const grab = await s.admin.send({
            to: s.collection, value: GRAM('1'),
            body: mintBody({ nameHash: a.h, owner: mallory.address, expiresAt: s.bc.now! + YEAR,
                             isReserved: false, emojiCount: 2, syncNonce: nonce,
                             individualContent: uriSuffixCell(name) }),
        });
        expect(exitOf(grab, s.itemAddr(a.h))).not.toBe(0);
        expect(await itemOwner(a.h)).toBe(alice.address.toString());
        expect(await registryOwner(a.h)).toBe(alice.address.toString());
    });
});
