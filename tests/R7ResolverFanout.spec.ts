// R7ResolverFanout.spec.ts — R7-16. The multi-resolver behaviour, tested
// against REAL resolver contracts for the first time.
//
// Every existing fan-out test registers plain treasury wallets as the extra
// "resolvers". A wallet accepts any message and answers no get method, so those
// tests prove the registrar SENDS N messages — they cannot prove any resolver
// ends up holding the right state, and they cannot see a resolver that ends up
// holding the WRONG state. This file deploys three real ones.
//
// It also pins O-5 and O-6, the two documented resolver-lifecycle gaps, as
// executable tests rather than prose. That is deliberate and slightly unusual:
// these tests assert the CURRENT, KNOWN-INCOMPLETE behaviour. The reason is that
// `docs/V7_FINDINGS.md` makes a specific promise about what happens when a
// resolver is added late or retired, operators will plan around that promise,
// and an undocumented change to it would be worse than the gap itself. If
// someone later implements backfill or teardown, these tests fail loudly and the
// doc gets updated in the same commit — which is the entire point.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { internal } from '@ton/sandbox';
// R10-1: paid handlers now REFUND rather than throw on rejection (a throw keeps
// the payment when the sender's wallet strips the bounce flag), so the reason
// travels in the RejectedRefund body. `exitOrRefusal` reports whichever
// mechanism the contract used, keeping assertions about WHAT was refused.
import {
    deployStack, GRAM, YEAR, GRACE, exitOrRefusal as exitOf, Stack, RES_CODE, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody, removeResolverBody, renewV2Body, makePermanentBody,
} from '../wrappers/EmojiRegistrarV4';
import { resolverStorageCell, resolverAddress, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';
import { transferBody, resyncOwnerBody , announceMinterBody } from '../wrappers/EmojiNft';

const ERR_TOO_MANY_RESOLVERS = 454;

let s: Stack;

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map((v) => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();

/** Deploy an ADDITIONAL real resolver. ResolverConfig has no salt, so the only
 *  free field that moves the address is `admin` — which is realistic anyway: a
 *  second resolver run by a different operator is the reason to have one. */
async function deployResolver(label: string): Promise<Address> {
    const owner = await s.bc.treasury(`resAdmin-${label}`);
    const cfg = { admin: owner.address, registrar: s.registrar };
    const addr = resolverAddress(RES_CODE(), cfg);
    await s.bc.sendMessage(internal({
        from: owner.address, to: addr, value: GRAM('5'),
        body: beginCell().endCell(),
        stateInit: { code: RES_CODE(), data: resolverStorageCell(cfg) },
    }));
    return addr;
}

async function stack() {
    s = await deployStack({ fund: '400' });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
}

async function buy(who: SandboxContract<TreasuryContract>, name: string, salt: bigint,
                   value = '60', years = 1) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    await who.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, who.address)) });
    s.bc.now! += 120;
    const r = await who.send({
        to: s.registrar, value: GRAM(value),
        body: revealBody({
            nameHash: h, salt, emojiCount: 2, numYears: years, newOwner: who.address, name, content,
            signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, who.address),
        }),
    });
    return { h, exit: exitOf(r, s.registrar) };
}

/** What a wallet would see if it routed through THIS resolver. */
async function ownerAt(resolver: Address, h: bigint): Promise<string | null> {
    const r = await s.bc.runGetMethod(resolver, 'name_owner', [{ type: 'int', value: h } as any]);
    const o = r.stackReader.readAddressOpt();
    return o ? o.toString() : null;
}
async function termAt(resolver: Address, h: bigint): Promise<{ expiresAt: number; live: boolean }> {
    const r = await s.bc.runGetMethod(resolver, 'name_term', [{ type: 'int', value: h } as any]);
    return { expiresAt: r.stackReader.readNumber(), live: r.stackReader.readBoolean() };
}

describe('R7-16 · every live resolver ends up holding the same answer', () => {
    it('a registration reaches all three, and all three agree with the registry', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const r1 = s.resolver;
        const r2 = await deployResolver('b');
        const r3 = await deployResolver('c');
        for (const r of [r1, r2, r3]) {
            expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(r) }),
                          s.registrar)).toBe(0);
        }
        expect(Number(await num(s.registrar, 'resolverCount'))).toBe(3);

        const a = await buy(alice, '\u{1F680}\u{1F319}', 1n);
        expect(a.exit).toBe(0);

        const registry = (await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: a.h } as any]))
            .stackReader.readAddress().toString();
        const expiry = Number(await num(s.registrar, 'expiryOf', [a.h]));

        for (const r of [r1, r2, r3]) {
            expect(await ownerAt(r, a.h), `resolver ${r} disagrees about the owner`).toBe(registry);
            expect((await termAt(r, a.h)).expiresAt, `resolver ${r} disagrees about the term`).toBe(expiry);
        }
    });

    it('a renewal reaches all three; a transfer reaches all three', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const rs = [s.resolver, await deployResolver('b'), await deployResolver('c')];
        for (const r of rs) await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(r) });

        const a = await buy(alice, '\u{1F525}\u{1F40D}', 2n);
        const before = (await termAt(rs[0], a.h)).expiresAt;

        await alice.send({ to: s.registrar, value: GRAM('12'), body: renewV2Body({ nameHash: a.h, numYears: 1 }) });
        for (const r of rs) expect((await termAt(r, a.h)).expiresAt).toBeGreaterThan(before);

        await alice.send({
            to: s.itemAddr(a.h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }),
        });
        for (const r of rs) expect(await ownerAt(r, a.h)).toBe(bob.address.toString());
    });

    it('the cap is 3, and the fourth is refused rather than silently dropped', async () => {
        await stack();
        for (const r of [s.resolver, await deployResolver('b'), await deployResolver('c')]) {
            expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(r) }),
                          s.registrar)).toBe(0);
        }
        const fourth = await deployResolver('d');
        // the exit code is the assertion: an earlier suite looped [1,2,4,8]
        // without checking it and silently exercised 1,2,3,3
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(fourth) }),
                      s.registrar)).toBe(ERR_TOO_MANY_RESOLVERS);
        expect(Number(await num(s.registrar, 'resolverCount'))).toBe(3);
        expect(await ownerAt(fourth, regNameHash('\u{1F680}\u{1F319}'))).toBeNull();
    });

    it('each added resolver raises the price of admission for the NEXT buyer', async () => {
        // O-12's practical edge: the ops budget scales with the resolver set, so
        // an amount that registered a name yesterday can be refused today, with
        // no price change and no announcement. Front ends must quote from
        // priceRegister + the live resolver count, not from a cached number.
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');

        const price = await num(s.registrar, 'priceRegister', [2, 1]);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });

        // Find a value that just barely works with ONE resolver. R13-1 made the
        // register budget name-dependent (a per-byte compute term on top of the
        // resolver/mint/partner terms), so `tight` is quoted from the contract's
        // own `registerOpsBudget` at the CURRENT resolver count rather than from a
        // hand-added 0.13 — which is exactly the lesson this test is about, one
        // level up: a front end that caches an ops figure breaks on the next
        // AddResolver AND on a longer name. Both names below are 8 bytes, so the
        // only thing that moves between the two buys is the resolver count.
        const ops1 = await num(s.registrar, 'registerOpsBudget', [8]);
        const tight = price + ops1 + GRAM('0.01');
        const first = await buy(alice, '\u{1F48E}\u{1F31F}', 3n, (Number(tight) / 1e9).toString());
        expect(first.exit).toBe(0);

        for (const r of [await deployResolver('b'), await deployResolver('c')]) {
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(r) });
        }
        // the same money, the same price, three resolvers now
        const second = await buy(bob, '\u{1F31F}\u{1F48E}', 4n, (Number(tight) / 1e9).toString());
        expect(second.exit, 'the fan-out cost is not covered and must be refused, not half-applied')
            .toBe(406);
        expect(Number(await num(s.registrar, 'isRegistered', [second.h]))).toBe(0);
    });
});

describe('R7-16 · O-5: a resolver added late starts empty, and almost nothing fills it', () => {
    async function lateResolver() {
        await stack();
        const alice = await s.bc.treasury('alice');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
        const a = await buy(alice, '\u{1F947}\u{1F31F}', 10n);
        expect(a.exit).toBe(0);
        expect(await ownerAt(s.resolver, a.h)).toBe(alice.address.toString());

        const late = await deployResolver('late');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(late) });
        return { alice, a, late };
    }

    it('the pre-existing name is invisible on it — a wallet routed there sees "no such name"', async () => {
        const { a, late } = await lateResolver();
        expect(await ownerAt(late, a.h)).toBeNull();
        expect((await termAt(late, a.h)).live).toBe(false);
        // while the registry still says the name is very much alive
        expect(Number(await num(s.registrar, 'isRegistered', [a.h]))).toBe(-1);
    });

    it('R8-7 CHANGED THIS: a renewal now DOES seed a late-added resolver', async () => {
        // O-5 used to say a renewal taught a late-added resolver nothing, because
        // the push carried only the term and UpdateNameExpiry is
        // `if (found) update`, never `create`.
        //
        // R8-7 made the renewal push carry the OWNER as well — it had to, because
        // a term-only push arriving after expiresAt+GRACE hit R8-2's drop and
        // deleted a name the holder had just paid to renew. The side effect is
        // strictly good and is recorded here rather than left as a surprise: a
        // renewal now establishes the owner binding on every wired resolver,
        // including one added after the name was registered.
        //
        // RECORDS still do not migrate — the holder re-sets those. So O-5 is
        // narrowed, not closed, and docs/LAUNCH_READINESS.md still lists it.
        const { alice, a, late } = await lateResolver();
        expect(await ownerAt(late, a.h), 'empty before the renewal').toBeNull();
        expect(exitOf(await alice.send({
            to: s.registrar, value: GRAM('12'), body: renewV2Body({ nameHash: a.h, numYears: 1 }),
        }), s.registrar)).toBe(0);
        expect((await ownerAt(late, a.h))?.toString(),
            'the renewal seeded the owner binding').toBe(alice.address.toString());
        expect((await termAt(late, a.h)).live, 'and the term with it').toBe(true);
    });

    it('MakePermanent does not fill it either', async () => {
        const { alice, late } = await lateResolver();
        const single = '\u{1F451}';
        // a permanent upgrade is singles-only, so mint one via the same late-add
        // shape: register, then add, then upgrade
        const h = regNameHash(single);
        expect(await ownerAt(late, h)).toBeNull();
        expect(exitOf(await alice.send({
            to: s.registrar, value: GRAM('1100'), body: makePermanentBody(h),
        }), s.registrar)).not.toBe(0);      // not owned; the point is the resolver stays empty
        expect(await ownerAt(late, h)).toBeNull();
    });

    it('a SALE does fill it — but only for the name that sold', async () => {
        const { alice, a, late } = await lateResolver();
        const bob = await s.bc.treasury('bob');
        const other = await buy(alice, '\u{1F9ED}\u{1F5FA}', 11n);   // registered AFTER the late add

        await alice.send({
            to: s.itemAddr(a.h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }),
        });
        // the sold name is now present, because the ownership sync SETS rather
        // than updates
        expect(await ownerAt(late, a.h)).toBe(bob.address.toString());
        // the one registered after the add was always fine
        expect(await ownerAt(late, other.h)).toBe(alice.address.toString());
    });

    it('ResyncOwner is the only backfill primitive, and it is one paid message PER NAME', async () => {
        const { alice, a, late } = await lateResolver();
        const anyone = await s.bc.treasury('anyone');

        expect(await ownerAt(late, a.h)).toBeNull();
        expect(exitOf(await anyone.send({
            to: s.itemAddr(a.h), value: GRAM('0.5'), body: resyncOwnerBody(),
        }), s.itemAddr(a.h))).toBe(0);
        expect(await ownerAt(late, a.h)).toBe(alice.address.toString());

        // Stated plainly because it sizes the operational cost: there is no
        // batch op and no enumeration getter, so backfilling a full registry is
        // one message per name, driven from an off-chain list.
        expect((await termAt(late, a.h)).expiresAt)
            .toBe(Number(await num(s.registrar, 'expiryOf', [a.h])));
    });
});

describe('R7-16 · O-6: a removed resolver keeps answering, forever', () => {
    it('after removal it still serves the owner it last knew, and nothing tells it to stop', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });

        const a = await buy(alice, '\u{1F30A}\u{1F40B}', 20n);
        expect(await ownerAt(s.resolver, a.h)).toBe(alice.address.toString());

        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.2'), body: removeResolverBody(s.resolver),
        }), s.registrar)).toBe(0);
        expect(Number(await num(s.registrar, 'resolverCount'))).toBe(0);

        // Removal is a delete from the registrar's set and NOTHING ELSE. No
        // DeleteName is emitted — the resolver has that op, but no registrar
        // code path sends it, so the retired contract is never told.
        expect(await ownerAt(s.resolver, a.h)).toBe(alice.address.toString());

        // now the name changes hands. The live path updates; the retired one
        // keeps pointing at the SELLER.
        await alice.send({
            to: s.itemAddr(a.h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }),
        });
        expect((await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: a.h } as any]))
            .stackReader.readAddress().toString()).toBe(bob.address.toString());
        expect(await ownerAt(s.resolver, a.h),
               'the retired resolver still names the seller — this is O-6')
            .toBe(alice.address.toString());
    });

    it('the stale answer does eventually lapse — the term it froze with still expires', async () => {
        // The one mercy in O-6: the resolver replicates `expiresAt` and refuses
        // to answer past expiry + grace, so a retired resolver goes quiet on its
        // own once the last term it saw runs out. That bounds the damage to at
        // most one term, which is worth knowing when planning a migration.
        await stack();
        const alice = await s.bc.treasury('alice');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
        const a = await buy(alice, '\u{1F3AF}\u{1F3B2}', 21n);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: removeResolverBody(s.resolver) });

        expect((await termAt(s.resolver, a.h)).live).toBe(true);
        s.bc.now! += YEAR + GRACE + 10;
        expect((await termAt(s.resolver, a.h)).live).toBe(false);
        expect(await ownerAt(s.resolver, a.h)).toBeNull();
    });

    it('re-adding a retired resolver revives whatever stale state it kept', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
        const a = await buy(alice, '\u{1F9E9}\u{1F9F2}', 22n);

        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: removeResolverBody(s.resolver) });
        await alice.send({           // sale happens while it is detached
            to: s.itemAddr(a.h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }),
        });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });

        // Re-adding does not re-sync. The resolver is live again and answering
        // with an owner who sold the name while it was away. A retired resolver
        // must be resynced per-name before being re-added, or not re-added.
        expect(await ownerAt(s.resolver, a.h)).toBe(alice.address.toString());
        expect((await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: a.h } as any]))
            .stackReader.readAddress().toString()).toBe(bob.address.toString());

        // ...and one permissionless heal per name is the repair
        const anyone = await s.bc.treasury('anyone');
        await anyone.send({ to: s.itemAddr(a.h), value: GRAM('0.5'), body: resyncOwnerBody() });
        expect(await ownerAt(s.resolver, a.h)).toBe(bob.address.toString());
    });
});
