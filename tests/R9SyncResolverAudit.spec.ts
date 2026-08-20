// R9SyncResolverAudit.spec.ts — round-9 adversarial audit of the cross-contract
// ownership-sync chain and the resolver.
//
// Surface: item --SyncOwner--> collection --OwnerSynced--> registrar
//          --SyncNameOwner--> resolver, plus the F-12 syncNonce stale-guard,
//          the grace boundary across all three contracts, and resolver
//          record/category accounting.
//
// Each test reports the concrete owner/exit evidence it checks so a clean bill
// is falsifiable rather than asserted.

import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { deployStack, GRAM, YEAR, GRACE, Stack, exitOf, rejectionReason, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody, renewV2Body,
} from '../wrappers/EmojiRegistrarV4';
import {
    setRecordBody, walletRecordCell, syncNameOwnerBody, updateNameExpiryBody, CATEGORY_WALLET,
} from '../wrappers/EmojiResolverV2';
import { transferBody, resyncOwnerBody , announceMinterBody } from '../wrappers/EmojiNft';

const OP_OWNER_SYNCED = 0x5ea3cc24;
const ERR_TOO_MANY_RECORDS = 407;
const ERR_NAME_EXPIRED = 406;
const PERMANENT_EXPIRY = 0xffffffff;   // registrar's PERMANENT_EXPIRY sentinel

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;
let mallory: SandboxContract<TreasuryContract>;

const NAME = '\u{1F680}\u{1F319}';   // 🚀🌙, tier-2
const query = () => Buffer.concat([Buffer.from(NAME, 'utf8'), Buffer.from([0])]);

/** OwnerSynced as the collection relays it to the registrar. */
function ownerSyncedBody(nameHash: bigint, newOwner: Address, syncNonce: number): Cell {
    return beginCell()
        .storeUint(OP_OWNER_SYNCED, 32).storeUint(0, 64)
        .storeUint(nameHash, 256).storeAddress(newOwner).storeUint(syncNonce, 32)
        .endCell();
}

async function registerVia(owner: SandboxContract<TreasuryContract>, salt: bigint) {
    const nameHash = regNameHash(NAME);
    const content = uriSuffixCell(NAME);
    await owner.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, owner.address)) });
    s.bc.now! += 120;
    const res = await owner.send({ to: s.registrar, value: GRAM('120'),
        body: revealBody({ nameHash, salt, emojiCount: 2, numYears: 1, newOwner: owner.address,
            name: NAME, content,
            signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar, owner.address) }) });
    return { nameHash, res };
}

async function setRec(from: SandboxContract<TreasuryContract>, labelHash: bigint, category: bigint) {
    return from.send({ to: s.resolver, value: GRAM('0.1'),
        body: setRecordBody({ labelHash, category, record: walletRecordCell(from.address) }) });
}

async function getInt(addr: Address, method: string, args: any[] = []) {
    const r = await s.bc.runGetMethod(addr, method, args);
    return r.stack ? BigInt((r.stack[0] as any).value) : 0n;
}
async function getBool(addr: Address, method: string, args: any[]) {
    return (await getInt(addr, method, args)) !== 0n;
}
async function regOwner(nameHash: bigint): Promise<Address> {
    const r = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: nameHash } as any]);
    return r.stackReader.readAddress();
}
async function resolverOwner(labelHash: bigint): Promise<Address | null> {
    const r = await s.bc.runGetMethod(s.resolver, 'name_owner', [{ type: 'int', value: labelHash } as any]);
    return r.stackReader.readAddressOpt();
}
async function itemOwner(nameHash: bigint): Promise<Address | null> {
    const r = await s.bc.runGetMethod(s.itemAddr(nameHash), 'get_nft_data', []);
    const st = r.stackReader;
    st.readBigNumber(); st.readBigNumber(); st.readAddress();  // init, index, collection
    return st.readAddressOpt();                                 // owner
}
async function ask(category: bigint = CATEGORY_WALLET) {
    const r = await s.bc.runGetMethod(s.resolver, 'dnsresolve', [
        { type: 'slice', cell: beginCell().storeBuffer(query()).endCell() } as any,
        { type: 'int', value: category } as any,
    ]);
    if (r.exitCode !== 0) return { bits: -1, value: null as Cell | null };
    const bits = Number((r.stack[0] as any).value);
    const e: any = r.stack[1];
    return { bits, value: e?.type === 'cell' ? (e.cell as Cell) : null };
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

// ───────────────────────────────────────────────────────────────────────────
// A. Resolver recordCount accounting (task hunt #3, the "double loadValue" line)
// ───────────────────────────────────────────────────────────────────────────
describe('A · recordCount cannot drift out of step with the real category count', () => {
    it('fills to MAX_CATEGORIES, a same-owner re-sync keeps records AND the cap', async () => {
        const { nameHash } = await registerVia(alice, 0xA11ce1n);
        const expiry = Number(await getInt(s.registrar, 'expiryOf', [{ type: 'int', value: nameHash } as any]));

        // 8 distinct categories → fills MAX_CATEGORIES_PER_NAME
        for (let i = 0; i < 8; i++) {
            const res = await setRec(alice, nameHash, BigInt(1000 + i));
            expect(exitOf(res, s.resolver), `record ${i} accepted`).toBe(0);
        }
        // 9th refused
        const ninth = await setRec(alice, nameHash, 9999n);
        expect(exitOf(ninth, s.resolver), '9th record refused pre-resync').toBe(ERR_TOO_MANY_RECORDS);

        // Same-owner SyncNameOwner — exactly what a permissionless ResyncOwner heal
        // or a renewal fan-out drives through the registrar. If the double
        // loadValue on resolver:254 dropped the count to 0 while keeping records,
        // the cap would reset and a 9th (10th, 11th…) would now be accepted.
        await s.bc.sendMessage(internal({
            from: s.registrar, to: s.resolver, value: GRAM('0.05'),
            body: syncNameOwnerBody({ labelHash: nameHash, newOwner: alice.address, expiresAt: expiry }),
        }));

        // records survived (V7-14: same owner keeps records)
        expect((await ask(BigInt(1000))).value, 'record 0 survived resync').not.toBeNull();
        expect((await ask(0n)).value, 'record dict survived resync').not.toBeNull();

        // …and the count survived too: a 9th is STILL refused
        const ninthAgain = await setRec(alice, nameHash, 8888n);
        expect(exitOf(ninthAgain, s.resolver), '9th still refused after resync').toBe(ERR_TOO_MANY_RECORDS);
    });

    it('deletes free a slot back and the counter tracks it (no permanent lockout)', async () => {
        const { nameHash } = await registerVia(alice, 0xA11ce2n);
        for (let i = 0; i < 8; i++) await setRec(alice, nameHash, BigInt(2000 + i));

        // delete two categories
        for (const cat of [2000n, 2001n]) {
            const res = await alice.send({ to: s.resolver, value: GRAM('0.1'),
                body: setRecordBody({ labelHash: nameHash, category: cat, record: null }) });
            expect(exitOf(res, s.resolver)).toBe(0);
        }
        // two new categories now fit exactly, then the cap bites again
        expect(exitOf(await setRec(alice, nameHash, 3001n), s.resolver), 'slot 1 freed').toBe(0);
        expect(exitOf(await setRec(alice, nameHash, 3002n), s.resolver), 'slot 2 freed').toBe(0);
        expect(exitOf(await setRec(alice, nameHash, 3003n), s.resolver), 'cap re-applies').toBe(ERR_TOO_MANY_RECORDS);
    });
});

// ───────────────────────────────────────────────────────────────────────────
// B. F-12 syncNonce stale-guard vs a permissionless ResyncOwner reverting a
//    post-grace re-registration (task hunt #1 / #4).
// ───────────────────────────────────────────────────────────────────────────
describe('B · a stale owner sync cannot revert a fresh re-registration', () => {
    it('registers→lapses→re-registers to a NEW owner across all three layers', async () => {
        const { nameHash } = await registerVia(alice, 0xB0b1n);
        await setRec(alice, nameHash, CATEGORY_WALLET);
        expect((await regOwner(nameHash)).toString()).toBe(alice.address.toString());
        expect(Number(await getInt(s.registrar, 'syncNonceOf', [{ type: 'int', value: nameHash } as any]))).toBe(1);

        s.bc.now! += YEAR + GRACE + 10;                 // past grace
        const { res } = await registerVia(bob, 0xB0b2n);
        expect(exitOf(res, s.registrar), 're-registration accepted').toBe(0);

        // all three layers now on bob, nonce bumped to 2
        expect((await regOwner(nameHash)).toString(), 'registry=bob').toBe(bob.address.toString());
        expect((await itemOwner(nameHash))?.toString(), 'item=bob').toBe(bob.address.toString());
        expect((await resolverOwner(nameHash))?.toString(), 'resolver=bob').toBe(bob.address.toString());
        expect(Number(await getInt(s.registrar, 'syncNonceOf', [{ type: 'int', value: nameHash } as any]))).toBe(2);
    });

    it('the stale relay an attacker can actually produce (old nonce) is DROPPED', async () => {
        const { nameHash } = await registerVia(alice, 0xB0b3n);
        s.bc.now! += YEAR + GRACE + 10;
        await registerVia(bob, 0xB0b4n);                // registry/item/resolver = bob, nonce 2

        // Alice's item held (alice, nonce=1) before the authoritative re-mint. The
        // only OwnerSynced the real chain can emit for her therefore carries
        // nonce=1. Deliver it late, authentically, from the collection:
        const r = await s.bc.sendMessage(internal({
            from: s.collection, to: s.registrar, value: GRAM('0.1'),
            body: ownerSyncedBody(nameHash, alice.address, 1),
        }));
        // handler returns 0 but the guard no-ops the write
        expect(exitOf(r, s.registrar)).toBe(0);
        expect((await regOwner(nameHash)).toString(), 'registry still bob').toBe(bob.address.toString());
        expect((await resolverOwner(nameHash))?.toString(), 'resolver still bob').toBe(bob.address.toString());
    });

    it('ResyncOwner fired on the live item after re-registration only re-asserts bob', async () => {
        const { nameHash } = await registerVia(alice, 0xB0b5n);
        s.bc.now! += YEAR + GRACE + 10;
        await registerVia(bob, 0xB0b6n);

        // permissionless heal by a stranger — reads the item's TRUE owner (bob)
        const r = await mallory.send({ to: s.itemAddr(nameHash), value: GRAM('0.5'), body: resyncOwnerBody() });
        expect(exitOf(r, s.registrar)).toBe(0);
        expect((await regOwner(nameHash)).toString(), 'registry=bob').toBe(bob.address.toString());
        expect((await resolverOwner(nameHash))?.toString(), 'resolver=bob').toBe(bob.address.toString());
    });

    // Defense-in-depth boundary: a CURRENT-nonce stale-owner message WOULD revert,
    // which is why sender-authentication (must be the collection) is load-bearing.
    // The real item can never emit (alice, nonce=2), so this is unreachable on
    // mainnet; it documents that the nonce alone is not the whole defense.
    it('[dep] a forged current-nonce collection message would revert — hence sender auth matters', async () => {
        const { nameHash } = await registerVia(alice, 0xB0b7n);
        s.bc.now! += YEAR + GRACE + 10;
        await registerVia(bob, 0xB0b8n);

        await s.bc.sendMessage(internal({
            from: s.collection, to: s.registrar, value: GRAM('0.1'),
            body: ownerSyncedBody(nameHash, alice.address, 2),   // forged: item never emits this
        }));
        expect((await regOwner(nameHash)).toString(), 'current-nonce forge reverts registry').toBe(alice.address.toString());
    });
});

// ───────────────────────────────────────────────────────────────────────────
// C. Grace boundary alignment across registrar / item / resolver (hunt #2),
//    lapsed-holder write (hunt #3), and the R8-7 last-second renewal (hunt #2).
// ───────────────────────────────────────────────────────────────────────────
describe('C · the grace boundary is the same single second in all three contracts', () => {
    async function itemWithinGrace(nameHash: bigint) {
        const r = await s.bc.runGetMethod(s.itemAddr(nameHash), 'get_name_record', []);
        const st = r.stackReader;
        st.readBigNumber(); st.readBoolean();          // expiresAt, isReserved
        return st.readBoolean();                        // isWithinGrace
    }
    async function resolverResolvable(nameHash: bigint) {
        const r = await s.bc.runGetMethod(s.resolver, 'name_term', [{ type: 'int', value: nameHash } as any]);
        const st = r.stackReader;
        st.readBigNumber();                             // expiresAt
        return st.readBoolean();                         // resolvable now
    }

    it('at exp+GRACE-1 all three say ALIVE; at exp+GRACE all three say DEAD', async () => {
        const { nameHash } = await registerVia(alice, 0xC0de1n);
        const exp = Number(await getInt(s.registrar, 'expiryOf', [{ type: 'int', value: nameHash } as any]));

        // last second of grace
        s.bc.now = exp + GRACE - 1;
        expect(await getBool(s.registrar, 'isAvailable', [{ type: 'int', value: nameHash } as any]), 'reg !available').toBe(false);
        expect(await getBool(s.registrar, 'inGracePeriod', [{ type: 'int', value: nameHash } as any]), 'reg inGrace').toBe(true);
        expect(await itemWithinGrace(nameHash), 'item withinGrace').toBe(true);
        expect(await resolverResolvable(nameHash), 'resolver resolvable').toBe(true);
        expect((await ask()).bits, 'dnsresolve live').toBeGreaterThan(0);

        // the boundary second
        s.bc.now = exp + GRACE;
        expect(await getBool(s.registrar, 'isAvailable', [{ type: 'int', value: nameHash } as any]), 'reg available').toBe(true);
        expect(await getBool(s.registrar, 'inGracePeriod', [{ type: 'int', value: nameHash } as any]), 'reg !inGrace').toBe(false);
        expect(await itemWithinGrace(nameHash), 'item !withinGrace').toBe(false);
        expect(await resolverResolvable(nameHash), 'resolver !resolvable').toBe(false);
        expect((await ask()).bits, 'dnsresolve dead').toBe(0);
    });

    it('a holder can write inside grace but not one second past it', async () => {
        const { nameHash } = await registerVia(alice, 0xC0de2n);
        const exp = Number(await getInt(s.registrar, 'expiryOf', [{ type: 'int', value: nameHash } as any]));

        s.bc.now = exp + GRACE - 1;                      // last second of grace
        expect(exitOf(await setRec(alice, nameHash, 4001n), s.resolver), 'write in grace').toBe(0);

        s.bc.now = exp + GRACE;                          // dead
        expect(exitOf(await setRec(alice, nameHash, 4002n), s.resolver), 'write refused past grace').toBe(ERR_NAME_EXPIRED);
    });

    it('R8-7 · a renewal landing in the last second of grace keeps the name resolving', async () => {
        const { nameHash } = await registerVia(alice, 0xC0de3n);
        await setRec(alice, nameHash, CATEGORY_WALLET);
        const exp = Number(await getInt(s.registrar, 'expiryOf', [{ type: 'int', value: nameHash } as any]));

        s.bc.now = exp + GRACE - 1;                      // last renewable second
        const rn = await alice.send({ to: s.registrar, value: GRAM('120'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        expect(exitOf(rn, s.registrar), 'renewal accepted at last second').toBe(0);
        expect(rejectionReason(rn, alice.address), 'not refunded').toBeNull();

        // advance PAST the old grace boundary, into the renewed term
        s.bc.now = exp + GRACE + 100;
        expect((await regOwner(nameHash)).toString(), 'registry still alice').toBe(alice.address.toString());
        expect((await resolverOwner(nameHash))?.toString(), 'resolver still alice').toBe(alice.address.toString());
        expect((await ask()).value, 'record survived renewal').not.toBeNull();
        expect((await ask()).bits, 'still resolves').toBeGreaterThan(0);
    });
});

// ───────────────────────────────────────────────────────────────────────────
// D. FINDING — MakePermanent still uses the TERM-ONLY push that R8-7 replaced
//    everywhere else. Its resolver message is UpdateNameExpiry(PERMANENT), and
//    if it lands one message-hop past exp+GRACE the resolver's R8-2 drop DELETES
//    the entry. RenewName was fixed (syncAllResolvers, owner+term, authoritative
//    → re-establishes); MakePermanent, the structurally identical handler on a
//    name the holder just PAID the permanent price for, was not (registrar:2188).
//
//    Reproduced at the resolver with the exact message MakePermanent emits, using
//    the same delayed-arrival methodology as tests/R8StaleBinding.spec.ts.
// ───────────────────────────────────────────────────────────────────────────
describe('D · MakePermanent term-only push loses resolution past the grace edge (R8-7 twin)', () => {
    it('the resolver DROPS a dead entry on UpdateNameExpiry(PERMANENT) — the buyer paid, the name goes dark', async () => {
        const { nameHash } = await registerVia(alice, 0xdead1n);
        await setRec(alice, nameHash, CATEGORY_WALLET);
        expect((await resolverOwner(nameHash))?.toString()).toBe(alice.address.toString());

        // MakePermanent clears its grace gate at T (nowTime < exp+GRACE) and fires
        // pushExpiryToResolvers(PERMANENT). The message lands a hop later, past the
        // edge. Model that exactly, as R8StaleBinding does for a renewal.
        s.bc.now! += YEAR + GRACE + 1;
        const r = await s.bc.sendMessage(internal({
            from: s.registrar, to: s.resolver, value: GRAM('0.1'),
            body: updateNameExpiryBody({ labelHash: nameHash, newExpiresAt: PERMANENT_EXPIRY }),
        }));
        expect(exitOf(r, s.resolver)).toBe(0);   // silent drop, not a throw

        // The registrar/item now regard the name as PERMANENT and owned by alice,
        // but the resolver entry is GONE — the product (resolution) is broken.
        expect(await resolverOwner(nameHash), 'resolver entry deleted').toBeNull();
        expect((await ask()).bits, 'permanent name does not resolve').toBe(0);
        // and alice cannot repair it herself: the name is unknown at the resolver
        const fix = await setRec(alice, nameHash, CATEGORY_WALLET);
        expect(exitOf(fix, s.resolver), 'owner locked out (404 name-unknown)').toBe(404);
    });

    it('CONTRAST — the authoritative push RenewName uses (SyncNameOwner) re-establishes it', async () => {
        const { nameHash } = await registerVia(alice, 0xdead2n);
        await setRec(alice, nameHash, CATEGORY_WALLET);

        s.bc.now! += YEAR + GRACE + 1;
        // exactly what a one-line fix (syncAllResolvers with rec.owner) would emit
        await s.bc.sendMessage(internal({
            from: s.registrar, to: s.resolver, value: GRAM('0.1'),
            body: syncNameOwnerBody({ labelHash: nameHash, newOwner: alice.address, expiresAt: PERMANENT_EXPIRY }),
        }));
        expect((await resolverOwner(nameHash))?.toString(), 'entry re-established for alice').toBe(alice.address.toString());
        expect((await ask()).bits, 'permanent name resolves').toBeGreaterThan(0);
    });
});
