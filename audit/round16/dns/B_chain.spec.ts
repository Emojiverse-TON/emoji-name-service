// R16/DNS · B — RESOLUTION CHAIN INTEGRITY.
//
// The one question this file exists to answer: can a wallet be made to resolve a
// name to an address its holder does not control?
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    deployStack, GRAM, GRACE, YEAR, Stack, exitOf, exitOrRefusal,
} from '../../../tests/_fixture';
import {
    setNftCollectionBody, pushTermBody, adoptItemBody, PUSH_TERM_MIN_VALUE,
} from '../../../wrappers/EmojiRegistrarV4';
import {
    itemSetRecordBody, transferBody, setMinterBody, announceMinterBody } from '../../../wrappers/EmojiNft';
import { walletRecordCell, CATEGORY_WALLET } from '../../../wrappers/EmojiResolverV2';
import {
    Z, subOf, zoneQuery, resolveAt, readRecord, register, itemState, regRecord, g,
} from './_dnsfix';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;
let mallory: SandboxContract<TreasuryContract>;

const NAME = '🚀🌙';

/** the full two-hop walk a wallet does: collection router -> the name's item */
async function walk(name: string, category = CATEGORY_WALLET) {
    const q = zoneQuery(name);
    const hop1 = await resolveAt(s, s.collection, subOf(q), category);
    if (hop1.exit !== 0 || hop1.bits === 0) return { ok: false, at: 'collection', address: null as Address | null, hop1 };
    const next = readRecord(hop1.cell);
    if (next.tag !== 0xba93 || !next.address) return { ok: false, at: 'collection', address: null, hop1 };
    const rest = q.subarray(hop1.bits / 8);
    const hop2 = await resolveAt(s, next.address, subOf(rest), category);
    if (hop2.exit !== 0 || hop2.bits !== rest.length * 8) {
        return { ok: false, at: 'item', address: null, hop1, hop2, item: next.address };
    }
    const rec = readRecord(hop2.cell);
    return {
        ok: rec.tag === 0x9fd3, at: 'item', address: rec.address, hop1, hop2, item: next.address,
    };
}

beforeEach(async () => {
    s = await deployStack({ fund: '120' });
    alice = await s.bc.treasury('alice');
    bob = await s.bc.treasury('bob');
    mallory = await s.bc.treasury('mallory');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
});

// ===========================================================================
describe('B1 · the honest lifecycle never points at the wrong wallet', () => {
    it('sale, lapse and re-registration all clear the previous holder', async () => {
        const { item, nameHash } = await register(s, alice, NAME, 2);
        await alice.send({
            to: item, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }),
        });
        const live = await walk(NAME);
        expect(live.address!.toString()).toBe(alice.address.toString());

        // sale
        await alice.send({
            to: item, value: GRAM('0.5'),
            body: transferBody({
                newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n,
            }),
        });
        const sold = await walk(NAME);
        console.log(`[B1] after sale: ok=${sold.ok} address=${sold.address ?? 'none'} ` +
            `(seller was ${alice.address.toString().slice(0, 10)}...)`);
        expect(sold.address).toBeNull();

        // bob sets his own, then lets it lapse
        await bob.send({
            to: item, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(bob.address) }),
        });
        expect((await walk(NAME)).address!.toString()).toBe(bob.address.toString());

        const st = await itemState(s, item);
        s.bc.now = st.expiresAt + 1;
        const inGrace = await walk(NAME);
        s.bc.now = st.expiresAt + GRACE - 1;
        const graceEnd = await walk(NAME);
        s.bc.now = st.expiresAt + GRACE;
        const dead = await walk(NAME);
        console.log(`[B1] expiry+1s -> ${inGrace.address ? 'bob' : 'none'}; ` +
            `grace-1s -> ${graceEnd.address ? 'bob' : 'none'}; ` +
            `grace boundary -> bits=${dead.hop2?.bits} address=${dead.address ?? 'none'}`);
        expect(inGrace.address!.toString()).toBe(bob.address.toString());
        expect(graceEnd.address!.toString()).toBe(bob.address.toString());
        expect(dead.address, 'past grace the name must resolve nowhere').toBeNull();

        // mallory re-registers it: records must be gone
        const r2 = await register(s, mallory, NAME, 2);
        expect(r2.exit).toBe(0);
        const after = await walk(NAME);
        console.log(`[B1] re-registered by mallory -> bits=${after.hop2?.bits} ` +
            `record=${after.address ?? 'none'}, recordCount=${(await itemState(s, item)).recordCount}`);
        expect(after.address).toBeNull();
        expect(nameHash).toBeGreaterThan(0n);
    });
});

// ===========================================================================
describe('B2 · PushTerm on a re-issued name resurrects the DEAD holder', () => {
    // R12-1-FIX exempted MINTER-ORIGINATED extensions from the record wipe, on the
    // stated ground that "the registrar refuses to originate an extension on a
    // lapsed name — so an authoritative extension is never a resurrection".
    // R13X-1's PushTerm, added later, is minter-originated, PERMISSIONLESS, and
    // pushes the term of a name the REGISTRAR considers live onto an item that is
    // dead and still belongs to somebody else.
    it('B2a a name re-registered while the mint could not land, then PushTerm-ed', async () => {
        // ---- 1. alice registers and points the name at her own wallet
        const { item, nameHash } = await register(s, alice, NAME, 2);
        await alice.send({
            to: item, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }),
        });
        expect((await walk(NAME)).address!.toString()).toBe(alice.address.toString());
        const aliceExpiry = (await itemState(s, item)).expiresAt;

        // ---- 2. the name lapses and the grace period runs out
        s.bc.now = aliceExpiry + GRACE + 10;
        const darkBefore = await walk(NAME);
        expect(darkBefore.address, 'a fully lapsed name resolves nowhere').toBeNull();

        // ---- 3. the collection's minter is pointed elsewhere. This is R13X-1's
        //         own model of the divergence (tests/R13XFixes.spec.ts
        //         rotateMinterAway) and R14-3's stated case: "the mint never
        //         landed ... across a minter rotation".
        await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: setMinterBody(mallory.address) });

        // ---- 4. bob buys the lapsed name. He pays; the registry records him;
        //         the mint is refused, so the ITEM still belongs to alice.
        const bobBal = await bob.getBalance();
        const r = await register(s, bob, NAME, 2);
        const bobPaid = bobBal - (await bob.getBalance());
        const reg = await regRecord(s, nameHash);
        const it0 = await itemState(s, item);
        console.log(`[B2a] bob paid ${g(bobPaid)} GRAM, reveal exit ${r.exit}. ` +
            `registry owner=${reg.owner!.toString().slice(0, 10)}.. nonce=${reg.syncNonce} exp=${reg.expiresAt}; ` +
            `item owner=${it0.owner!.toString().slice(0, 10)}.. exp=${it0.expiresAt} records=${it0.recordCount}`);
        expect(r.exit, 'the registrar accepts and charges bob').toBe(0);
        expect(reg.owner!.toString()).toBe(bob.address.toString());
        expect(it0.owner!.toString(), 'the item never heard about it').toBe(alice.address.toString());
        expect(it0.recordCount, "and still holds alice's wallet record").toBe(1);

        // ---- 5. the state is BROKEN but SAFE: the name resolves nowhere.
        const dark = await walk(NAME);
        console.log(`[B2a] before the heal: item bits=${dark.hop2?.bits}, resolves to ${dark.address ?? 'nothing'}`);
        expect(dark.address).toBeNull();

        // ---- 6. the operator notices and restores the minter (R13X-1 X1b).
        await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: setMinterBody(s.registrar) });

        // ---- 7. ANYONE now fires the permissionless PushTerm. Cost: one message.
        const before = await mallory.getBalance();
        const push = await mallory.send({
            to: s.registrar, value: PUSH_TERM_MIN_VALUE + GRAM('0.05'),
            body: pushTermBody(nameHash),
        });
        const cost = before - (await mallory.getBalance());
        const it1 = await itemState(s, item);
        const after = await walk(NAME);
        console.log(`[B2a] PushTerm by a stranger for ${g(cost)} GRAM -> registrar ${exitOf(push, s.registrar)}, ` +
            `collection ${exitOf(push, s.collection)}, item ${exitOf(push, item)}`);
        console.log(`[B2a] item now: owner=${it1.owner!.toString().slice(0, 10)}.. ` +
            `expiresAt ${it0.expiresAt} -> ${it1.expiresAt} (registry ${reg.expiresAt}), ` +
            `inGrace=${it1.inGrace}, records=${it1.recordCount}`);
        console.log(`[B2a] >>> ${NAME} now resolves to ${after.address}\n` +
            `      registry owner (who paid) : ${bob.address.toString()}\n` +
            `      resolved wallet           : ${after.address}\n` +
            `      alice (lapsed, paid nothing): ${alice.address.toString()}`);

        expect(it1.expiresAt, 'the dead item was extended to the new registration').toBe(reg.expiresAt);
        expect(it1.recordCount, 'and the dead holder\'s record was NOT wiped').toBe(1);
        expect(after.address!.toString(),
            'the name bob paid for now resolves to alice').toBe(alice.address.toString());
        expect(after.address!.toString()).not.toBe(bob.address.toString());
    });

    it('B2b and it hands the lapsed holder back a saleable NFT', async () => {
        const { item, nameHash } = await register(s, alice, NAME, 2);
        const aliceExpiry = (await itemState(s, item)).expiresAt;
        s.bc.now = aliceExpiry + GRACE + 10;
        await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: setMinterBody(mallory.address) });
        await register(s, bob, NAME, 2);
        await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: setMinterBody(s.registrar) });

        // before the heal alice cannot move the NFT: the item is past grace
        const t0 = await alice.send({
            to: item, value: GRAM('0.5'),
            body: transferBody({ newOwner: mallory.address, responseDestination: alice.address, forwardTonAmount: 0n }),
        });
        const exitBefore = exitOf(t0, item);

        await mallory.send({
            to: s.registrar, value: PUSH_TERM_MIN_VALUE + GRAM('0.05'), body: pushTermBody(nameHash),
        });

        const t1 = await alice.send({
            to: item, value: GRAM('0.5'),
            body: transferBody({ newOwner: mallory.address, responseDestination: alice.address, forwardTonAmount: 0n }),
        });
        const exitAfter = exitOf(t1, item);
        const owner = (await itemState(s, item)).owner;
        console.log(`[B2b] alice transferring the NFT of a name BOB paid for: ` +
            `before PushTerm exit ${exitBefore} (410 = expired), after PushTerm exit ${exitAfter}; ` +
            `item owner now ${owner!.toString().slice(0, 10)}..`);
        expect(exitBefore, 'past grace the NFT is frozen').toBe(410);
        expect(exitAfter, 'after the heal the lapsed holder can sell it again').toBe(0);
        expect(owner!.toString()).toBe(mallory.address.toString());
    });

    it('B2c AdoptItem — the repair that SHOULD have run — does wipe, so the two race', async () => {
        const { item, nameHash } = await register(s, alice, NAME, 2);
        await alice.send({
            to: item, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }),
        });
        const aliceExpiry = (await itemState(s, item)).expiresAt;
        s.bc.now = aliceExpiry + GRACE + 10;
        await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: setMinterBody(mallory.address) });
        await register(s, bob, NAME, 2);
        await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: setMinterBody(s.registrar) });

        // the attacker gets there first
        await mallory.send({
            to: s.registrar, value: PUSH_TERM_MIN_VALUE + GRAM('0.05'), body: pushTermBody(nameHash),
        });
        const poisoned = await walk(NAME);

        // bob eventually notices and adopts
        const ad = await bob.send({
            to: s.registrar, value: GRAM('0.2'), body: adoptItemBody(nameHash),
        });
        const healed = await walk(NAME);
        const st = await itemState(s, item);
        console.log(`[B2c] after PushTerm the name resolved to ` +
            `${poisoned.address!.toString() === alice.address.toString() ? 'ALICE (wrong)' : poisoned.address}; ` +
            `after bob's AdoptItem (exit ${exitOf(ad, s.registrar)}) owner=` +
            `${st.owner!.toString().slice(0, 10)}.., records=${st.recordCount}, ` +
            `resolves to ${healed.address ?? 'nothing'}`);
        expect(poisoned.address!.toString()).toBe(alice.address.toString());
        expect(st.owner!.toString(), 'adopt is the correct repair').toBe(bob.address.toString());
        expect(healed.address, 'and it does wipe').toBeNull();
    });
});
