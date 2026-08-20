// LENS: cross-contract sync and async ordering.
//
// FINDING (proven below): UpdateNameExpiry (0x9f81b3d2) extends a resolver
// entry's term keyed on labelHash ALONE. It never carries or checks the owner,
// and it happily extends an entry that has already passed expiresAt + GRACE.
//
// Consequence: any resolver binding that has drifted stale — a resolver that was
// detached and re-attached (a documented, supported operator action:
// R7ResolverFanout.spec.ts:305), or one that missed a single SyncNameOwner for
// any reason — is kept alive FOREVER by the true owner's own ordinary renewals,
// because the renewal fan-out reaches every registered resolver and blindly
// pushes the term forward.
//
// docs/V7_FINDINGS.md:1358 states the opposite as the mitigation for O-6:
//   "a retired resolver ... goes quiet on its own once the last term it saw
//    runs out. O-6's damage is bounded to one term."
// and tests/R7ResolverFanout.spec.ts:288 pins that bound as a green test. Both
// are only true while the resolver stays OUT of the fan-out set.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { deployStack, GRAM, YEAR, GRACE, exitOf, Stack } from '../_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody, removeResolverBody, renewV2Body,
} from '../../wrappers/EmojiRegistrarV4';
import {
    CATEGORY, setRecordBody, walletRecordCell, subdomainCell,
    syncNameOwnerBody, updateNameExpiryBody, parseWalletRecord,
} from '../../wrappers/EmojiResolverV2';
import { transferBody, resyncOwnerBody , announceMinterBody } from '../../wrappers/EmojiNft';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;   // seller
let bob: SandboxContract<TreasuryContract>;     // buyer / true owner
let mallory: SandboxContract<TreasuryContract>; // the seller's chosen payee

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();

async function resolverOwner(h: bigint): Promise<string | null> {
    const r = await s.bc.runGetMethod(s.resolver, 'name_owner', [{ type: 'int', value: h } as any]);
    const a = r.stackReader.readAddressOpt();
    return a ? a.toString() : null;
}
async function resolverTerm(h: bigint) {
    const r = await s.bc.runGetMethod(s.resolver, 'name_term', [{ type: 'int', value: h } as any]);
    return { expiresAt: r.stackReader.readNumber(), live: r.stackReader.readBoolean() };
}
async function registryOwner(h: bigint): Promise<string> {
    return (await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]))
        .stackReader.readAddress().toString();
}
const registryExpiry = async (h: bigint) => Number(await num(s.registrar, 'expiryOf', [h]));

/** exactly what a TEP-81 wallet would get back for `<label>.<parent>.ton`. */
async function dnsWallet(label: string): Promise<string | null> {
    const r = await s.bc.runGetMethod(s.resolver, 'dnsresolve', [
        { type: 'slice', cell: subdomainCell(label) } as any,
        { type: 'int', value: CATEGORY.wallet } as any,
    ]);
    const st = r.stackReader;
    st.readBigNumber();
    const c = st.readCellOpt();
    return c ? parseWalletRecord(c).toString() : null;
}

async function buy(who: SandboxContract<TreasuryContract>, name: string, salt: bigint) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    await who.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(h, salt, who.address)) });
    s.bc.now! += 120;
    const r = await who.send({
        to: s.registrar, value: GRAM('1200'),
        body: revealBody({
            nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: who.address, name, content,
            signature: signAttestationV2(h, 2, content, s.signer.secretKey, 4102444800, s.registrar, who.address),
        }),
    });
    return { h, exit: exitOf(r, s.registrar) };
}

const setRec = async (who: SandboxContract<TreasuryContract>, h: bigint, cat: bigint, rec: Cell | null) =>
    exitOf(await who.send({ to: s.resolver, value: GRAM('0.1'),
        body: setRecordBody({ labelHash: h, category: cat, record: rec }) }), s.resolver);

const renew = async (who: SandboxContract<TreasuryContract>, h: bigint) =>
    exitOf(await who.send({ to: s.registrar, value: GRAM('40'),
        body: renewV2Body({ nameHash: h, numYears: 1 }) }), s.registrar);

const transfer = async (from: SandboxContract<TreasuryContract>, h: bigint, to: Address) =>
    exitOf(await from.send({ to: s.itemAddr(h), value: GRAM('1'),
        body: transferBody({ newOwner: to, responseDestination: from.address, forwardTonAmount: 0n }) }),
        s.itemAddr(h));

/** the documented, supported operator sequence that produces a stale binding:
 *  detach the resolver for maintenance, a name sells while it is away, re-attach.
 *  (R7ResolverFanout.spec.ts:305 pins exactly this as expected behaviour.) */
async function staleBinding(name: string, salt: bigint) {
    const { h, exit } = await buy(alice, name, salt);
    expect(exit).toBe(0);
    expect(await setRec(alice, h, CATEGORY.wallet, walletRecordCell(alice.address))).toBe(0);
    expect(await dnsWallet(name)).toBe(alice.address.toString());

    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: removeResolverBody(s.resolver) });
    expect(await transfer(alice, h, bob.address)).toBe(0);
    expect(await registryOwner(h)).toBe(bob.address.toString());
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });

    expect(await resolverOwner(h), 'stale (this much is documented as O-6)')
        .toBe(alice.address.toString());
    return h;
}

beforeEach(async () => {
    s = await deployStack({ fund: '400' });
    alice = await s.bc.treasury('alice');
    bob = await s.bc.treasury('bob');
    mallory = await s.bc.treasury('mallory');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
});

// ===========================================================================
describe('F1 · the buyer\'s renewals keep the SELLER\'s binding alive forever', () => {
    it('five annual renewals later the name still resolves to the seller', async () => {
        const NAME = '\u{1F30A}\u{1F40B}';
        const h = await staleBinding(NAME, 1n);

        for (let yr = 0; yr < 5; yr++) {
            s.bc.now = (await registryExpiry(h)) - 100;   // bob renews just before expiry
            expect(await renew(bob, h), `renew year ${yr}`).toBe(0);
            // the renewal fan-out reaches this resolver and extends the STALE entry
            expect((await resolverTerm(h)).expiresAt,
                   `year ${yr}: stale entry tracks the registry term exactly`)
                .toBe(await registryExpiry(h));
        }

        // >5 years after the sale, past the original term + grace many times over
        expect((await resolverTerm(h)).live,
               'the documented "bounded to one term" mercy does not hold').toBe(true);
        expect(await registryOwner(h)).toBe(bob.address.toString());
        expect(await resolverOwner(h)).toBe(alice.address.toString());
        expect(await dnsWallet(NAME),
               'a wallet routed here still pays the SELLER, five years on')
            .toBe(alice.address.toString());
    });

    it('and the seller can re-point the live name at any address, at will', async () => {
        const NAME = '\u{1F9ED}\u{1F5FA}';
        const h = await staleBinding(NAME, 2n);

        s.bc.now = (await registryExpiry(h)) - 100;
        expect(await renew(bob, h)).toBe(0);
        s.bc.now! += YEAR - 200;
        expect(await renew(bob, h)).toBe(0);

        // SetRecord's only liveness gate is entry.isResolvable(), which the
        // BUYER's renewals keep true. The seller is still `entry.owner` here.
        expect(await setRec(alice, h, CATEGORY.wallet, walletRecordCell(mallory.address)),
               'the seller still has write access years after the sale').toBe(0);
        expect(await dnsWallet(NAME),
               'the seller re-pointed a name they no longer own at a third address')
            .toBe(mallory.address.toString());
        expect(await registryOwner(h)).toBe(bob.address.toString());

        // the only repair is still one paid ResyncOwner per name
        await mallory.send({ to: s.itemAddr(h), value: GRAM('0.5'), body: resyncOwnerBody() });
        expect(await resolverOwner(h)).toBe(bob.address.toString());
        expect(await dnsWallet(NAME)).toBeNull();
    });
});

// ===========================================================================
describe('F2 · a renewal RESURRECTS a stale entry the resolver had already retired', () => {
    it('dead and fail-safe -> live and pointing at the seller, in one ordinary renewal', async () => {
        const NAME = '\u{1F3AF}\u{1F3B2}';
        const { h, exit } = await buy(alice, NAME, 3n);
        expect(exit).toBe(0);
        expect(await setRec(alice, h, CATEGORY.wallet, walletRecordCell(alice.address))).toBe(0);

        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: removeResolverBody(s.resolver) });
        expect(await transfer(alice, h, bob.address)).toBe(0);
        // bob renews twice while the resolver is detached, so the registry term
        // runs ahead of the frozen one
        expect(await renew(bob, h)).toBe(0);
        expect(await renew(bob, h)).toBe(0);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });

        // the frozen term lapses. THIS IS THE FAIL-SAFE WORKING: name_owner is
        // null, dnsresolve returns nothing, nobody can be paid the wrong address.
        s.bc.now! += YEAR + GRACE + 10;
        expect((await resolverTerm(h)).live, 'retired: fail-safe').toBe(false);
        expect(await resolverOwner(h)).toBeNull();
        expect(await dnsWallet(NAME)).toBeNull();

        // one ordinary renewal by the true owner undoes it
        expect(await renew(bob, h)).toBe(0);
        expect((await resolverTerm(h)).live, 'resurrected').toBe(true);
        expect(await resolverOwner(h), 'resurrected as the SELLER').toBe(alice.address.toString());
        expect(await dnsWallet(NAME), 'and the seller\'s old record came back with it')
            .toBe(alice.address.toString());

        // and the seller's write access came back too
        expect(await setRec(alice, h, CATEGORY.wallet, walletRecordCell(mallory.address))).toBe(0);
        expect(await dnsWallet(NAME)).toBe(mallory.address.toString());
    });
});

// ===========================================================================
// F3 · mechanism note. UpdateNameExpiry is guarded extend-only (R7-9) precisely
// because shortening a term is an attack; SyncNameOwner writes the same field
// with no guard at all. Not independently reachable from emoji_registrar_v4 —
// every SyncNameOwner it emits carries its own current record — but it means the
// R7-9 guard is only half of the field's protection, which matters the moment
// the resolver is pointed at a different registrar.
// ===========================================================================
describe('F3 · the two writers of expiresAt are guarded asymmetrically', () => {
    async function asRegistrar(body: Cell) {
        return s.bc.sendMessage(internal({
            from: s.registrar, to: s.resolver, value: GRAM('0.05'), body, bounce: false,
        }));
    }

    it('UpdateNameExpiry refuses to shorten (408); SyncNameOwner does it silently', async () => {
        const NAME = '\u{1F680}\u{1F319}';
        const { h } = await buy(alice, NAME, 4n);
        const good = await registryExpiry(h);
        const past = s.bc.now! - GRACE - 10;

        expect(exitOf(await asRegistrar(updateNameExpiryBody({ labelHash: h, newExpiresAt: past })),
                      s.resolver), 'R7-9 guard').toBe(408);
        expect((await resolverTerm(h)).expiresAt).toBe(good);

        expect(exitOf(await asRegistrar(
            syncNameOwnerBody({ labelHash: h, newOwner: alice.address, expiresAt: past })),
            s.resolver), 'no guard on this path').toBe(0);
        expect((await resolverTerm(h)).live, 'name knocked out of resolution').toBe(false);
        expect(await resolverOwner(h)).toBeNull();
    });
});
