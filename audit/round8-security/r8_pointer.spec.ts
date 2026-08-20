// r8_pointer.spec.ts — SECURITY SWEEP, LENS: THE RESOLVER POINTER (R8-1).
//
// `dns.resolver` on the collection is the single pointer that every name in the
// zone resolves through. R8-1 gave it the SetMinter/ApplyMinter/CancelMinter
// shape "deliberately: one pattern to reason about". It copied four of the five
// guarantees. The fifth — R7-12, "THE SUCCESSOR INHERITS NOTHING UNAPPROVED" —
// lives inside the AcceptAdmin handler, which clears `pendingMinter` and does
// not know `pendingResolver` exists.
//
// Everything below is run against the prebuilt build/*.boc.b64.

import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell, beginCell, contractAddress } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { deployStack, GRAM, Stack, RES_CODE, exitOf } from '../_fixture';
import {
    regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody,
} from '../../wrappers/EmojiRegistrarV4';
import {
    setResolverBody, applyResolverBody, cancelResolverBody,
    changeAdminBody, acceptAdminBody, setMinterBody, applyMinterBody,
    lockHandoverBody, COLLECTION_HANDOVER_TIMELOCK as TL, announceMinterBody } from '../../wrappers/EmojiNft';
import {
    setRecordBody, walletRecordCell, syncNameOwnerBody, resolverStorageCell,
    CATEGORY_WALLET,
} from '../../wrappers/EmojiResolverV2';
import { resolve } from '../../wrappers/tonDnsClient';

const NAME = '\u{1F680}\u{1F319}';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;      // the honest holder
let mallory: SandboxContract<TreasuryContract>;    // the departing admin
let successor: SandboxContract<TreasuryContract>;  // the incoming admin
let bystander: SandboxContract<TreasuryContract>;  // anybody at all

async function ask(at: Address, bytes: Buffer, category: bigint = CATEGORY_WALLET) {
    const r = await s.bc.runGetMethod(at, 'dnsresolve', [
        { type: 'slice', cell: beginCell().storeBuffer(bytes).endCell() } as any,
        { type: 'int', value: category } as any,
    ]);
    if (r.exitCode !== 0) return { bits: -1, data: null as Cell | null, exit: r.exitCode };
    const e: any = r.stack[1];
    return { bits: Number((r.stack[0] as any).value), data: (e?.type === 'cell' ? e.cell : null), exit: 0 };
}

const client = async (address: string, _m: string,
                      args: { subdomain: Buffer; category: bigint }) => {
    const r = await ask(Address.parse(address), args.subdomain, args.category);
    if (r.exit !== 0) throw new Error(`exit_code ${r.exit}`);
    return { bits: r.bits, data: r.data };
};

async function collectionResolver() {
    const r = await s.bc.runGetMethod(s.collection, 'collection_resolver', []);
    const sr = r.stackReader;
    return { resolver: sr.readAddress(), pending: sr.readAddressOpt(), at: sr.readNumber() };
}

/** The getter R7-11 shipped so that "staged state must be readable". */
async function handover() {
    const r = await s.bc.runGetMethod(s.collection, 'handover', []);
    const sr = r.stackReader;
    return {
        admin: sr.readAddress(), pendingAdmin: sr.readAddressOpt(), pendingAdminAt: sr.readNumber(),
        minter: sr.readAddress(), pendingMinter: sr.readAddressOpt(), pendingMinterAt: sr.readNumber(),
        locked: sr.readBoolean(),
    };
}

async function registerToAlice() {
    const nameHash = regNameHash(NAME);
    const salt = 0xbeefn;
    const content = uriSuffixCell(NAME);
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
    s.bc.now! += 120;
    await alice.send({ to: s.registrar, value: GRAM('120'),
        body: revealBody({ nameHash, salt, emojiCount: 2, numYears: 1, newOwner: alice.address,
            name: NAME, content,
            signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, 4102444800, s.registrar, alice.address) }) });
    await alice.send({ to: s.resolver, value: GRAM('0.1'),
        body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
            record: walletRecordCell(alice.address) }) });
    return nameHash;
}

/** A second, fully functional record contract that mallory controls end to end. */
async function deployMalloryResolver(nameHash: bigint): Promise<Address> {
    const st = resolverStorageCell({ admin: mallory.address, registrar: mallory.address });
    const addr = contractAddress(0, { code: RES_CODE(), data: st });
    await s.bc.sendMessage(internal({
        from: mallory.address, to: addr, value: GRAM('5'),
        body: beginCell().endCell(), stateInit: { code: RES_CODE(), data: st },
    }));
    // mallory is its registrar, so she binds the name to herself and points the
    // wallet record at her own address.
    await mallory.send({ to: addr, value: GRAM('0.2'),
        body: syncNameOwnerBody({ labelHash: nameHash, newOwner: mallory.address,
            expiresAt: s.bc.now! + 10 * 31536000 }) });
    await mallory.send({ to: addr, value: GRAM('0.2'),
        body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
            record: walletRecordCell(mallory.address) }) });
    return addr;
}

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    successor = await s.bc.treasury('successor');
    bystander = await s.bc.treasury('bystander');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(s.resolver) });
    // the DEPARTING admin is the collection admin itself
    mallory = s.admin;
});

// ===========================================================================
// FINDING — R7-12 was never applied to the DNS pointer.
// ===========================================================================
describe('R8-1 · a staged resolver survives the admin handover that R7-12 was written to stop', () => {
    it('CONTROL: the sibling slot IS cleared by AcceptAdmin (R7-12 works for minter)', async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: lockHandoverBody() });
        await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: changeAdminBody(successor.address) });
        await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: setMinterBody(bystander.address) });
        expect((await handover()).pendingMinter!.toString()).toBe(bystander.address.toString());

        s.bc.now! += TL + 1;
        expect(exitOf(await successor.send({ to: s.collection, value: GRAM('0.2'),
            body: acceptAdminBody() }), s.collection)).toBe(0);

        expect((await handover()).pendingMinter, 'R7-12 clears the minter').toBeNull();
        expect(exitOf(await bystander.send({ to: s.collection, value: GRAM('0.2'),
            body: applyMinterBody() }), s.collection)).toBe(412);   // nothing pending
    });

    it('THE BUG: the same scenario on the DNS slot leaves a live, mature time bomb', async () => {
        const nameHash = await registerToAlice();
        const evil = await deployMalloryResolver(nameHash);

        // baseline: the zone resolves 🚀🌙 to alice, through the honest resolver
        const before = await resolve(client, s.collection.toString(), NAME);
        expect(before.ok, before.reason).toBe(true);
        expect(before.address!.toString()).toBe(alice.address.toString());

        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: lockHandoverBody() });

        // t0: the departing admin nominates the successor, publicly.
        await mallory.send({ to: s.collection, value: GRAM('0.2'),
            body: changeAdminBody(successor.address) });

        // t0 + 48h - 60s: still admin for one more minute. Arm the pointer.
        s.bc.now! += TL - 60;
        await mallory.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(evil) });
        expect((await collectionResolver()).pending!.toString()).toBe(evil.toString());

        // t0 + 48h + 1: the successor accepts. This is the moment R7-12 is about.
        s.bc.now! += 61;
        expect(exitOf(await successor.send({ to: s.collection, value: GRAM('0.2'),
            body: acceptAdminBody() }), s.collection)).toBe(0);

        // The getter R7-11 shipped as "the warning window" reports an all-clear:
        // it has no DNS field at all.
        const h = await handover();
        expect(h.admin.toString()).toBe(successor.address.toString());
        expect(h.pendingAdmin, 'clean').toBeNull();
        expect(h.pendingMinter, 'clean — R7-12 did its job here').toBeNull();

        // ...while the DNS pointer still carries the departing admin's change.
        const st = await collectionResolver();
        expect(st.pending, 'SURVIVED THE HANDOVER').not.toBeNull();
        expect(st.pending!.toString()).toBe(evil.toString());

        // 48 hours after the handover completed, a stranger fires the finish op.
        s.bc.now! += TL;
        expect(exitOf(await bystander.send({ to: s.collection, value: GRAM('0.2'),
            body: applyResolverBody() }), s.collection), 'permissionless apply lands').toBe(0);
        expect((await collectionResolver()).resolver.toString()).toBe(evil.toString());

        // END TO END: the zone now answers every name through mallory's contract.
        const after = await resolve(client, s.collection.toString(), NAME);
        expect(after.ok, after.reason).toBe(true);
        expect(after.hops.map(x => x.resolver)).toEqual([s.collection.toString(), evil.toString()]);
        expect(after.address!.toString(),
            'the name alice owns now resolves to mallory').toBe(mallory.address.toString());
        expect(after.address!.toString()).not.toBe(alice.address.toString());

        // alice still owns the NFT and the record — nothing about her state changed.
        const honest = await ask(s.resolver,
            Buffer.concat([Buffer.from(NAME, 'utf8'), Buffer.from([0])]));
        const p = honest.data!.beginParse(); p.loadUint(16);
        expect(p.loadAddress().toString()).toBe(alice.address.toString());
    });

    it('and the new admin cannot undo it inside 48 hours', async () => {
        const nameHash = await registerToAlice();
        const evil = await deployMalloryResolver(nameHash);
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: lockHandoverBody() });
        await mallory.send({ to: s.collection, value: GRAM('0.2'),
            body: changeAdminBody(successor.address) });
        s.bc.now! += TL - 60;
        await mallory.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(evil) });
        s.bc.now! += 61;
        await successor.send({ to: s.collection, value: GRAM('0.2'), body: acceptAdminBody() });
        s.bc.now! += TL;
        await bystander.send({ to: s.collection, value: GRAM('0.2'), body: applyResolverBody() });
        expect((await collectionResolver()).resolver.toString()).toBe(evil.toString());

        // the new admin notices and repoints. It only STAGES.
        expect(exitOf(await successor.send({ to: s.collection, value: GRAM('0.2'),
            body: setResolverBody(s.resolver) }), s.collection)).toBe(0);
        expect((await collectionResolver()).resolver.toString(),
            'still hijacked').toBe(evil.toString());
        expect(exitOf(await successor.send({ to: s.collection, value: GRAM('0.2'),
            body: applyResolverBody() }), s.collection)).toBe(411);   // timelock active

        // the whole zone misdirects for a further 48h with no way to shorten it
        const mid = await resolve(client, s.collection.toString(), NAME);
        expect(mid.address!.toString()).toBe(mallory.address.toString());

        s.bc.now! += TL;
        await successor.send({ to: s.collection, value: GRAM('0.2'), body: applyResolverBody() });
        const fixed = await resolve(client, s.collection.toString(), NAME);
        expect(fixed.address!.toString()).toBe(alice.address.toString());
    });

    it('the co-staged variant works too: both slots mature together, apply wins the race', async () => {
        const nameHash = await registerToAlice();
        const evil = await deployMalloryResolver(nameHash);
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: lockHandoverBody() });
        await mallory.send({ to: s.collection, value: GRAM('0.2'),
            body: changeAdminBody(successor.address) });
        await mallory.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(evil) });

        s.bc.now! += TL + 1;
        await successor.send({ to: s.collection, value: GRAM('0.2'), body: acceptAdminBody() });
        // mature the instant the successor takes the chair
        expect(exitOf(await bystander.send({ to: s.collection, value: GRAM('0.2'),
            body: applyResolverBody() }), s.collection)).toBe(0);
        expect((await collectionResolver()).resolver.toString()).toBe(evil.toString());
        const after = await resolve(client, s.collection.toString(), NAME);
        expect(after.address!.toString()).toBe(mallory.address.toString());
    });
});

// ===========================================================================
// Everything else the lens asked about, that did NOT break.
// ===========================================================================
describe('probes that held', () => {
    beforeEach(async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: lockHandoverBody() });
    });
    const target = Address.parse('EQD__________________________________________0vo');

    it('apply twice / apply after cancel / cancel with nothing pending', async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(target) });
        s.bc.now! += TL + 1;
        expect(exitOf(await bystander.send({ to: s.collection, value: GRAM('0.2'),
            body: applyResolverBody() }), s.collection)).toBe(0);
        expect(exitOf(await bystander.send({ to: s.collection, value: GRAM('0.2'),
            body: applyResolverBody() }), s.collection)).toBe(412);
        expect((await collectionResolver()).resolver.toString()).toBe(target.toString());

        // cancel with nothing pending: no assert, but also no state change
        expect(exitOf(await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: cancelResolverBody() }), s.collection)).toBe(0);
        expect((await collectionResolver()).resolver.toString()).toBe(target.toString());
        expect((await collectionResolver()).pending).toBeNull();
    });

    it('two SetResolvers in a row: the second wins AND restarts the full 48h', async () => {
        const first = Address.parse('EQD__________________________________________0vo');
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(first) });
        const t1 = (await collectionResolver()).at;
        s.bc.now! += TL - 10;
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(s.registrar) });
        const st = await collectionResolver();
        expect(st.pending!.toString()).toBe(s.registrar.toString());
        expect(st.at).toBe(s.bc.now! + TL);
        expect(st.at).toBeGreaterThan(t1);
        s.bc.now! += 11;                       // past the ORIGINAL maturity
        expect(exitOf(await bystander.send({ to: s.collection, value: GRAM('0.2'),
            body: applyResolverBody() }), s.collection), 'no early apply').toBe(411);
    });

    it('CancelResolver by a non-admin is refused; it cannot be used to grief', async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(target) });
        expect(exitOf(await bystander.send({ to: s.collection, value: GRAM('0.2'),
            body: cancelResolverBody() }), s.collection)).toBe(401);
        expect((await collectionResolver()).pending!.toString()).toBe(target.toString());
    });

    it('addr_none is refused by the zero-address guard, same as a zero hash', async () => {
        const none = beginCell().storeUint(0x61b4dd3a, 32).storeUint(0, 64)
            .storeAddress(null).endCell();
        const r = await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: none });
        const code = exitOf(r, s.collection)!;
        expect([410, 9], `got ${code}`).toContain(code);
        expect((await collectionResolver()).pending).toBeNull();
        expect((await collectionResolver()).resolver.toString()).toBe(s.resolver.toString());
    });

    it('a stranger cannot stage, and cannot lock, and cannot ChangeAdmin', async () => {
        for (const body of [setResolverBody(bystander.address), lockHandoverBody(),
                            changeAdminBody(bystander.address)]) {
            expect(exitOf(await bystander.send({ to: s.collection, value: GRAM('0.2'), body }),
                          s.collection)).toBe(401);
        }
        expect((await collectionResolver()).resolver.toString()).toBe(s.resolver.toString());
    });

    it('a pointer at a non-resolver address fails CLOSED for a TEP-81 client', async () => {
        await registerToAlice();
        await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: setResolverBody(alice.address) });     // a plain wallet
        s.bc.now! += TL + 1;
        await bystander.send({ to: s.collection, value: GRAM('0.2'), body: applyResolverBody() });
        const r = await resolve(client, s.collection.toString(), NAME);
        expect(r.ok, 'must not resolve to anything').toBe(false);
        expect(r.address).toBeNull();
    });

    it('a pointer at the collection ITSELF does not loop — the \\0 rule stops it', async () => {
        await registerToAlice();
        await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: setResolverBody(s.collection) });
        s.bc.now! += TL + 1;
        await bystander.send({ to: s.collection, value: GRAM('0.2'), body: applyResolverBody() });
        const r = await resolve(client, s.collection.toString(), NAME);
        expect(r.ok).toBe(false);
        // hop 2 is asked the remainder with NO leading \0, which dnsresolve
        // refuses with (0, null) — so a self-referential pointer is one wasted
        // hop, not an unbounded walk.
        expect(r.hops.length).toBe(2);
        expect(r.hops[1].resolvedBits).toBe(0);
        expect(r.reason).toMatch(/not found/);
    });
});

// ===========================================================================
// SECOND FINDING — the pointer moves, the RECORDS do not.
//
// The contract comment, the wrapper doc and R8OneAddress all state that one
// SetResolver "moves every name in the collection to a new record contract",
// "without touching 25,000 items", and that "nothing had to be migrated". The
// only test of that claim points the zone at a dummy address and re-reads the
// pointer. Nothing checks that a name still RESOLVES afterwards.
// ===========================================================================
describe('R8-1 · repointing the zone at a correctly-built successor takes every existing name dark', () => {
    it('the documented resolver upgrade returns 0 for a name that resolved a block earlier', async () => {
        const nameHash = await registerToAlice();
        const live = await resolve(client, s.collection.toString(), NAME);
        expect(live.ok, live.reason).toBe(true);
        expect(live.address!.toString()).toBe(alice.address.toString());

        // The successor record contract, built EXACTLY right: same code, our
        // admin, our registrar. Nothing hostile, nothing misconfigured.
        const st = resolverStorageCell({ admin: successor.address, registrar: s.registrar });
        const v2 = contractAddress(0, { code: RES_CODE(), data: st });
        await s.bc.sendMessage(internal({
            from: s.admin.address, to: v2, value: GRAM('5'),
            body: beginCell().endCell(), stateInit: { code: RES_CODE(), data: st },
        }));
        // ...and registered with the registrar so it receives the fan-out.
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(v2) });

        // the one message the design says ships the upgrade
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(v2) });
        expect((await collectionResolver()).resolver.toString()).toBe(v2.toString());

        // the pointer moved; the name did not.
        const after = await resolve(client, s.collection.toString(), NAME);
        expect(after.hops.map(x => x.resolver)).toEqual([s.collection.toString(), v2.toString()]);
        expect(after.ok, 'EVERY existing name in the zone is now unresolvable').toBe(false);
        expect(after.hops[1].resolvedBits).toBe(0);

        // AddResolver only feeds FUTURE syncs; there is no backfill op anywhere.
        const owner = await s.bc.runGetMethod(v2, 'name_owner', [{ type: 'int', value: nameHash } as any]);
        expect(owner.stackReader.readAddressOpt(), 'the successor holds no names at all').toBeNull();
    });

    it('healing it costs one permissionless message PER NAME, which is the cost R8-1 claims to avoid', async () => {
        const nameHash = await registerToAlice();
        const st = resolverStorageCell({ admin: successor.address, registrar: s.registrar });
        const v2 = contractAddress(0, { code: RES_CODE(), data: st });
        await s.bc.sendMessage(internal({
            from: s.admin.address, to: v2, value: GRAM('5'),
            body: beginCell().endCell(), stateInit: { code: RES_CODE(), data: st },
        }));
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(v2) });
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(v2) });
        expect((await resolve(client, s.collection.toString(), NAME)).ok).toBe(false);

        // the only repair path: drive the item -> collection -> registrar ->
        // fan-out chain, once, for this ONE name.
        const { resyncOwnerBody } = await import('../../wrappers/EmojiNft');
        await bystander.send({ to: s.itemAddr(nameHash), value: GRAM('0.5'), body: resyncOwnerBody() });

        // the BINDING comes back...
        const owner = await s.bc.runGetMethod(v2, 'name_owner',
            [{ type: 'int', value: nameHash } as any]);
        expect(owner.stackReader.readAddressOpt()!.toString()).toBe(alice.address.toString());

        // ...but the holder's RECORDS do not. SyncNameOwner wipes on a rebind,
        // and this contract had no prior owner to compare against, so the wallet
        // record alice paid to set is simply not there. The name is "resolvable"
        // and points at nothing: every holder must re-set every record by hand.
        const healed = await resolve(client, s.collection.toString(), NAME);
        expect(healed.ok).toBe(false);
        expect(healed.reason).toMatch(/terminal record was none/);
        expect(healed.hops[1].resolvedBits).toBeGreaterThan(0);
        expect(healed.address).toBeNull();
    });
});

// ===========================================================================
describe('bootstrap window', () => {
    it('the deploy-time default points at the ADMIN WALLET until wiring runs', async () => {
        const fresh = await deployStack();
        const r = await fresh.bc.runGetMethod(fresh.collection, 'collection_resolver', []);
        expect(r.stackReader.readAddress().toString()).toBe(fresh.admin.address.toString());
    });

    it('a bootstrap SetResolver clears any pending slot as it applies', async () => {
        // (pendingResolver can only be non-null while locked, so this is a
        //  belt-and-braces check that the unlocked path does not leave one behind)
        await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: setResolverBody(bystander.address) });
        const st = await collectionResolver();
        expect(st.resolver.toString()).toBe(bystander.address.toString());
        expect(st.pending).toBeNull();
        expect(st.at).toBe(0);
    });
});
