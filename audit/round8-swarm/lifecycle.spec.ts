// lifecycle.spec.ts — SWARM LENS: EXPIRY, GRACE AND RESURRECTION.
//
// Scratch/adversarial probes against emoji_resolver_v2.tolk's term replica:
//   - UpdateNameExpiry (0x9f81b3d2) / ERR_EXPIRY_NOT_EXTEND (408)
//   - the F-6 lapse gate and its exact boundary
//   - the "wipe on owner change" claim in the contract header
//   - the V7-22 per-name category cap surviving a redundant same-owner sync
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { deployStack, GRAM, YEAR, GRACE, exitOf, Stack, RES_CODE } from '../_fixture';
import {
    regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    renewV2Body, adminMintBody, makePermanentBody, signAttestationV2,
    setNftCollectionBody, addResolverBody, removeResolverBody,
} from '../../wrappers/EmojiRegistrarV4';
import {
    setRecordBody, walletRecordCell, parseWalletRecord, verifyPrimaryName,
    CATEGORY_WALLET, CATEGORY, textRecordCell, resolverStorageCell, resolverAddress,
    updateNameExpiryBody, syncNameOwnerBody,
} from '../../wrappers/EmojiResolverV2';
import { transferBody, resyncOwnerBody , announceMinterBody } from '../../wrappers/EmojiNft';

let s: Stack;

// ---------- helpers ----------

function suffix(label: string): Cell {
    return beginCell().storeBuffer(Buffer.from(label, 'utf8')).storeUint(0, 8).endCell();
}

async function dnsresolve(at: Address, sub: Cell, category: bigint = CATEGORY_WALLET) {
    try {
        const r = await s.bc.runGetMethod(at, 'dnsresolve', [
            { type: 'slice', cell: sub } as any,
            { type: 'int', value: category } as any,
        ]);
        return { bits: r.stackReader.readNumber(), record: r.stackReader.readCellOpt(), throwCode: 0 };
    } catch (e: any) {
        const m = /exit_code: (-?\d+)/.exec(e.message);
        return { bits: -1, record: null as Cell | null, throwCode: m ? +m[1] : -999 };
    }
}

async function nameOwner(at: Address, h: bigint): Promise<string | null> {
    const r = await s.bc.runGetMethod(at, 'name_owner', [{ type: 'int', value: h } as any]);
    const o = r.stackReader.readAddressOpt();
    return o ? o.toString() : null;
}

async function nameTerm(at: Address, h: bigint) {
    const r = await s.bc.runGetMethod(at, 'name_term', [{ type: 'int', value: h } as any]);
    return { expiresAt: r.stackReader.readNumber(), live: r.stackReader.readBoolean() };
}

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map((v) => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();

async function registryOwner(h: bigint): Promise<string | null> {
    try {
        return (await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]))
            .stackReader.readAddress().toString();
    } catch { return null; }
}

async function stack() {
    s = await deployStack({ fund: '600' });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
}

let saltSeq = 1000n;
async function register(buyer: SandboxContract<TreasuryContract>, name: string,
                        emojiCount: number, numYears = 1) {
    const nameHash = regNameHash(name);
    const salt = saltSeq++;
    const content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    s.bc.now! += 120;
    const res = await buyer.send({ to: s.registrar, value: GRAM('160'),
        body: revealBody({ nameHash, salt, emojiCount, numYears, newOwner: buyer.address,
            name, content,
            signature: signAttestationV2(nameHash, emojiCount, content, s.signer.secretKey, 4102444800, s.registrar, buyer.address) }) });
    return { nameHash, exit: exitOf(res, s.registrar) };
}

async function setWallet(owner: SandboxContract<TreasuryContract>, h: bigint, wallet: Address,
                         at?: Address) {
    return owner.send({ to: at ?? s.resolver, value: GRAM('0.1'),
        body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(wallet) }) });
}

// ===========================================================================
// L1 — the V7-22 per-name category cap must survive a redundant same-owner sync
//      (ResyncOwner is PERMISSIONLESS: anyone can drive SyncNameOwner with the
//       unchanged owner, which takes the `keepRecords != null` branch)
// ===========================================================================
describe('L1 · recordCount across a same-owner SyncNameOwner', () => {
    it('a permissionless ResyncOwner on a name that already has records', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const anyone = await s.bc.treasury('anyone');
        const { nameHash: h, exit } = await register(alice, '\u{1F680}\u{1F319}', 2, 1);
        expect(exit).toBe(0);

        // fill the name to the V7-22 cap: 8 categories
        const cats = [CATEGORY.wallet, CATEGORY.site, CATEGORY.storage, CATEGORY.telegram,
                      CATEGORY.profile, CATEGORY.avatar, CATEGORY.dnsNextResolver, 999n];
        for (const c of cats) {
            const r = await alice.send({ to: s.resolver, value: GRAM('0.1'),
                body: setRecordBody({ labelHash: h, category: c, record: textRecordCell('x') }) });
            expect(exitOf(r, s.resolver), `writing category ${c}`).toBe(0);
        }
        // the 9th must be refused (407)
        expect(exitOf(await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: h, category: 1234n, record: textRecordCell('y') }) }),
            s.resolver)).toBe(407);

        // now a stranger drives a redundant sync (owner unchanged, records present)
        const rs = await anyone.send({ to: s.itemAddr(h), value: GRAM('0.5'), body: resyncOwnerBody() });
        expect(exitOf(rs, s.itemAddr(h)), 'ResyncOwner on the item').toBe(0);
        const resolverExit = exitOf(rs, s.resolver);
        console.log('L1: resolver exit on same-owner sync =', resolverExit);

        // owner + records must be intact
        expect(await nameOwner(s.resolver, h)).toBe(alice.address.toString());
        const all = await dnsresolve(s.resolver, suffix('\u{1F680}\u{1F319}'), 0n);
        expect(all.record, 'records must survive a same-owner sync').not.toBeNull();

        // and the cap must STILL be 8 — if recordCount was reset the 9th now lands
        const ninth = await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: h, category: 1234n, record: textRecordCell('y') }) });
        console.log('L1: 9th category after resync exit =', exitOf(ninth, s.resolver));
        expect(exitOf(ninth, s.resolver),
               'V7-22 cap must survive a redundant sync').toBe(407);
    });
});

// ===========================================================================
// L2 — exact lifecycle boundaries against the registrar
// ===========================================================================
describe('L2 · expiry / grace boundaries', () => {
    it('at expiresAt, at +GRACE-1, at +GRACE: resolution and writability', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const { nameHash: h } = await register(alice, '\u{1F525}\u{1F40D}', 2, 1);
        await setWallet(alice, h, alice.address);
        const exp = (await nameTerm(s.resolver, h)).expiresAt;

        s.bc.now = exp;                                  // exactly at expiry
        expect((await nameTerm(s.resolver, h)).live, 'at expiry: still in grace').toBe(true);
        expect(exitOf(await setWallet(alice, h, alice.address), s.resolver)).toBe(0);

        s.bc.now = exp + GRACE - 1;                      // last second of grace
        expect((await nameTerm(s.resolver, h)).live).toBe(true);
        expect(exitOf(await setWallet(alice, h, alice.address), s.resolver)).toBe(0);
        expect(Number(await num(s.registrar, 'isAvailable', [h])), 'registrar still holds it').toBe(0);

        s.bc.now = exp + GRACE;                          // the exact release instant
        expect((await nameTerm(s.resolver, h)).live, 'F-6/V7-7 boundary').toBe(false);
        expect(await nameOwner(s.resolver, h)).toBeNull();
        expect((await dnsresolve(s.resolver, suffix('\u{1F525}\u{1F40D}'))).record).toBeNull();
        expect(exitOf(await setWallet(alice, h, alice.address), s.resolver)).toBe(406);
        expect(Number(await num(s.registrar, 'isAvailable', [h])), 'registrar released it').toBe(-1);
    });
});

// ===========================================================================
// L3 — the header claim: "a transferred name NEVER resolves to the previous
//      owner's wallet". Happy path first.
// ===========================================================================
describe('L3 · wipe-on-transfer, happy path', () => {
    it('a straight sale wipes the seller record end to end', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const { nameHash: h } = await register(alice, '\u{1F48E}\u{1F31F}', 2, 1);
        await setWallet(alice, h, alice.address);
        const before = await dnsresolve(s.resolver, suffix('\u{1F48E}\u{1F31F}'));
        expect(parseWalletRecord(before.record!).toString()).toBe(alice.address.toString());

        await alice.send({ to: s.itemAddr(h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }) });

        expect(await nameOwner(s.resolver, h)).toBe(bob.address.toString());
        expect((await dnsresolve(s.resolver, suffix('\u{1F48E}\u{1F31F}'))).record,
               'seller record must be gone').toBeNull();
    });

    it('post-grace re-registration by a NEW owner wipes the old records', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const name = '\u{1F30A}\u{1F40B}';
        const { nameHash: h } = await register(alice, name, 2, 1);
        await setWallet(alice, h, alice.address);
        s.bc.now! += YEAR + GRACE + 10;
        expect((await dnsresolve(s.resolver, suffix(name))).record).toBeNull();  // F-6

        const again = await register(bob, name, 2, 1);
        expect(again.exit).toBe(0);
        expect(await nameOwner(s.resolver, h)).toBe(bob.address.toString());
        expect((await dnsresolve(s.resolver, suffix(name))).record,
               'the buyer must not inherit the lapsed holder\'s record').toBeNull();
    });

    it('post-grace re-registration by the SAME owner RESURRECTS the old records', async () => {
        // V7-14 made the wipe conditional on an owner change. That means a name
        // that lapsed, sat dead for a full grace period and was then re-bought by
        // the same address comes back with every record it had before, including
        // any dns_next_resolver delegation. Documented here, not claimed as a bug.
        await stack();
        const alice = await s.bc.treasury('alice');
        const name = '\u{1F947}\u{1F31F}';
        const { nameHash: h } = await register(alice, name, 2, 1);
        await setWallet(alice, h, alice.address);
        s.bc.now! += YEAR + GRACE + 10;
        const again = await register(alice, name, 2, 1);
        expect(again.exit).toBe(0);
        const r = await dnsresolve(s.resolver, suffix(name));
        console.log('L3: same-owner re-registration keeps records =', r.record !== null);
    });
});


// ===========================================================================
// L4 — RESURRECTION #1: a stale binding is REFRESHED by a renewal, not retired.
//
// R7ResolverFanout.spec.ts:288 asserts the mercy that bounds O-6:
//     "the stale answer does eventually lapse — the term it froze with still
//      expires ... That bounds the damage to at most one term."
// UpdateNameExpiry (0x9f81b3d2) writes `e.expiresAt` on whatever entry it finds
// without ever re-checking WHO that entry names, so a renewal re-arms the frozen
// term instead. RenewName has no owner check either, so the SELLER can drive it.
// ===========================================================================
describe('L4 · a stale binding is refreshed by renewal, not retired', () => {
    async function desynced(name: string, years = 1) {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const { nameHash: h, exit } = await register(alice, name, 2, years);
        expect(exit).toBe(0);
        await setWallet(alice, h, alice.address);

        // The resolver misses exactly ONE SyncNameOwner. Driven here through the
        // documented O-6 retire/re-attach window; a fan-out message dropped by
        // syncAllResolvers (SEND_MODE_IGNORE_ERRORS, fire-and-forget) reaches an
        // identical state, as does a resolver that was added late.
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: removeResolverBody(s.resolver) });
        await alice.send({ to: s.itemAddr(h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
        return { alice, bob, name, h };
    }

    it('the stale entry serves the SELLER wallet record and her primary name still verifies', async () => {
        const { alice, bob, name, h } = await desynced('\u{1F9ED}\u{1F5FA}');
        expect(await registryOwner(h), 'registry moved').toBe(bob.address.toString());
        expect(await nameOwner(s.resolver, h), 'resolver did not').toBe(alice.address.toString());

        const r = await dnsresolve(s.resolver, suffix(name));
        expect(r.record, 'the seller record was never wiped').not.toBeNull();
        expect(parseWalletRecord(r.record!).toString()).toBe(alice.address.toString());
        // the contract header claims wiping makes the seller's primary name fail
        // the reverse contract's forward-verify round trip. It does not here.
        expect(verifyPrimaryName(r.record, alice.address)).toBe(true);
        expect(verifyPrimaryName(r.record, bob.address)).toBe(false);
    });

    it('a renewal PAID BY THE SELLER carries the stale binding past its own lapse point', async () => {
        const { alice, bob, name, h } = await desynced('\u{1F9E9}\u{1F9F2}');
        const t0 = await nameTerm(s.resolver, h);
        const deadline = t0.expiresAt + GRACE;      // when O-6 promises silence

        // RenewName asserts nothing about the sender: anyone may pay to renew.
        expect(exitOf(await alice.send({ to: s.registrar, value: GRAM('80'),
            body: renewV2Body({ nameHash: h, numYears: 5 }) }), s.registrar),
            'the seller may renew a name she has already sold').toBe(0);

        const t1 = await nameTerm(s.resolver, h);
        expect(t1.expiresAt).toBeGreaterThan(t0.expiresAt);

        // walk to the instant the stale answer was supposed to go quiet, and past
        s.bc.now = deadline + 1;
        expect((await nameTerm(s.resolver, h)).live,
               'O-6 mercy broken: the stale answer did not lapse').toBe(true);
        expect(await nameOwner(s.resolver, h)).toBe(alice.address.toString());
        const r = await dnsresolve(s.resolver, suffix(name));
        expect(parseWalletRecord(r.record!).toString(),
               'a wallet resolving this name pays the SELLER').toBe(alice.address.toString());
        expect(await registryOwner(h), 'while the registry, the NFT and the market say bob')
            .toBe(bob.address.toString());
        const itemOwner = (await s.bc.runGetMethod(s.itemAddr(h), 'get_nft_data'));
        itemOwner.stackReader.readBoolean(); itemOwner.stackReader.readBigNumber();
        itemOwner.stackReader.readAddress();
        expect(itemOwner.stackReader.readAddressOpt()!.toString()).toBe(bob.address.toString());
    });

    it('CONTROL: with no renewal the very same setup does go quiet', async () => {
        const { name, h } = await desynced('\u{1F94B}\u{1F94A}');
        const t0 = await nameTerm(s.resolver, h);
        s.bc.now = t0.expiresAt + GRACE + 1;
        expect((await nameTerm(s.resolver, h)).live).toBe(false);
        expect(await nameOwner(s.resolver, h)).toBeNull();
        expect((await dnsresolve(s.resolver, suffix(name))).record).toBeNull();
    });

    it('it is renewable again and again — the redirect has no natural end', async () => {
        const { alice, name, h } = await desynced('\u{1F3AF}\u{1F3B2}');
        let last = (await nameTerm(s.resolver, h)).expiresAt;
        for (let i = 0; i < 3; i++) {
            expect(exitOf(await alice.send({ to: s.registrar, value: GRAM('80'),
                body: renewV2Body({ nameHash: h, numYears: 5 }) }), s.registrar)).toBe(0);
            const t = await nameTerm(s.resolver, h);
            expect(t.expiresAt).toBeGreaterThan(last);
            last = t.expiresAt;
            s.bc.now! += 5 * YEAR;                  // burn the term, then renew again
        }
        expect((await nameTerm(s.resolver, h)).live).toBe(true);
        expect(await nameOwner(s.resolver, h)).toBe(alice.address.toString());
        const r = await dnsresolve(s.resolver, suffix(name));
        expect(parseWalletRecord(r.record!).toString()).toBe(alice.address.toString());
    });
});

// ===========================================================================
// L5 — RESURRECTION #2, the sharper one. Here the stale entry has ALREADY gone
//      quiet: F-6 did its job and dnsresolve returned (0, null). A renewal by
//      the name's LEGITIMATE new owner then brings the dead entry back to life
//      pointing at the previous holder. UpdateNameExpiry converts a fail-safe
//      state into a fail-open one.
// ===========================================================================
describe('L5 · a renewal raises a DEAD binding into a wrong answer', () => {
    it('lapsed -> re-registered by bob -> bob renews -> the resolver answers ALICE', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const name = '\u{1F30A}\u{1F40B}';

        const { nameHash: h, exit } = await register(alice, name, 2, 1);
        expect(exit).toBe(0);
        await setWallet(alice, h, alice.address);

        // the resolver misses the post-grace re-registration sync
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: removeResolverBody(s.resolver) });
        s.bc.now! += YEAR + GRACE + 10;                   // alice's name lapses for good
        const again = await register(bob, name, 2, 1);    // bob buys it, fair and square
        expect(again.exit).toBe(0);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });

        // F-6 IS WORKING: the resolver holds alice's dead entry and stays silent.
        expect((await nameTerm(s.resolver, h)).live).toBe(false);
        expect(await nameOwner(s.resolver, h)).toBeNull();
        expect((await dnsresolve(s.resolver, suffix(name))).record).toBeNull();

        // bob renews his own name. One ordinary, correctly-authorised message.
        expect(exitOf(await bob.send({ to: s.registrar, value: GRAM('80'),
            body: renewV2Body({ nameHash: h, numYears: 1 }) }), s.registrar)).toBe(0);

        // ...and the dead entry is now live again, naming ALICE.
        const t = await nameTerm(s.resolver, h);
        expect(t.live, 'a lapsed entry was resurrected by a renewal').toBe(true);
        expect(await nameOwner(s.resolver, h)).toBe(alice.address.toString());
        const r = await dnsresolve(s.resolver, suffix(name));
        expect(r.record, 'and it serves the record of a holder from two terms ago').not.toBeNull();
        expect(parseWalletRecord(r.record!).toString()).toBe(alice.address.toString());
        expect(await registryOwner(h)).toBe(bob.address.toString());

        // the buyer cannot even repair it himself: he is not the entry's owner
        expect(exitOf(await setWallet(bob, h, bob.address), s.resolver)).toBe(403);
        // and alice, who owns nothing, still has write access to the live entry
        expect(exitOf(await setWallet(alice, h, alice.address), s.resolver)).toBe(0);
    });
});

// ===========================================================================
// L6 — MakePermanent pushes 0xFFFFFFFF through the same unchecked path, so the
//      wrong answer stops being time-bounded at all.
// ===========================================================================
describe('L6 · MakePermanent pins a stale binding forever', () => {
    it('the true owner buys permanence and freezes the seller record for good', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const name = '\u{1F451}';                        // singles are AdminMint/auction only
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.6'),
            body: adminMintBody({ nameHash: h, emojiCount: 1, numYears: 1, owner: alice.address,
                name, content,
                signature: signAttestationV2(h, 1, content, s.signer.secretKey, 4102444800, s.registrar, s.admin.address) }) }),
            s.registrar)).toBe(0);
        await setWallet(alice, h, alice.address);

        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: removeResolverBody(s.resolver) });
        await alice.send({ to: s.itemAddr(h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
        expect(await nameOwner(s.resolver, h)).toBe(alice.address.toString());

        const price = await num(s.registrar, 'permanentPrice');
        expect(exitOf(await bob.send({ to: s.registrar, value: price + GRAM('3'),
            body: makePermanentBody(h) }), s.registrar), 'bob owns it and upgrades it').toBe(0);

        const t = await nameTerm(s.resolver, h);
        expect(t.expiresAt, 'registrar PERMANENT_EXPIRY landed on alice\'s entry').toBe(0xffffffff);
        s.bc.now! += YEAR * 60;
        expect((await nameTerm(s.resolver, h)).live, 'never lapses now').toBe(true);
        expect(await nameOwner(s.resolver, h)).toBe(alice.address.toString());
        expect(parseWalletRecord((await dnsresolve(s.resolver, suffix(name))).record!).toString())
            .toBe(alice.address.toString());
    });
});

// ===========================================================================
// L7 — the same end state reached WITHOUT touching the registrar's resolver set.
//      A co-operator's resolver (R7-16 models exactly this: "a second resolver
//      run by a different operator is the reason to have one") refuses a single
//      SyncNameOwner. The registrar sends the fan-out NoBounce +
//      SEND_MODE_IGNORE_ERRORS, so it never learns. Then a renewal arrives.
// ===========================================================================
describe('L7 · one refused sync at a third-party resolver is enough', () => {
    it('a resolver that misses one sync is then RE-ARMED by the next renewal', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const name = '\u{1F525}\u{1F40D}';

        // a second, independently operated resolver
        const op = await s.bc.treasury('coOperator');
        const cfg = { admin: op.address, registrar: s.registrar };
        const r2 = resolverAddress(RES_CODE(), cfg);
        await s.bc.sendMessage(internal({
            from: op.address, to: r2, value: GRAM('5'), body: beginCell().endCell(),
            stateInit: { code: RES_CODE(), data: resolverStorageCell(cfg) },
        }));
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(r2) });

        const { nameHash: h, exit } = await register(alice, name, 2, 1);
        expect(exit).toBe(0);
        await setWallet(alice, h, alice.address, r2);
        expect(await nameOwner(r2, h)).toBe(alice.address.toString());

        // this resolver is momentarily not accepting the registrar's syncs. (Any
        // cause does: mid-rotation, frozen for rent, out of gas, a dropped send.)
        await op.send({ to: r2, value: GRAM('0.1'),
            body: beginCell().storeUint(0xe5366d8b, 32).storeUint(0, 64)
                .storeAddress(op.address).endCell() });

        const sale = await alice.send({ to: s.itemAddr(h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }) });
        expect(exitOf(sale, r2), 'the sync is refused, 402, and nobody is told').toBe(402);
        expect(await nameOwner(s.resolver, h), 'the healthy resolver moved').toBe(bob.address.toString());
        expect(await nameOwner(r2, h), 'this one did not').toBe(alice.address.toString());

        // the operator repairs the pointer, unaware that one name desynced
        await op.send({ to: r2, value: GRAM('0.1'),
            body: beginCell().storeUint(0xe5366d8b, 32).storeUint(0, 64)
                .storeAddress(s.registrar).endCell() });

        const t0 = await nameTerm(r2, h);
        s.bc.now! += YEAR - 1000;                       // nearly lapsed, still renewable
        expect(exitOf(await bob.send({ to: s.registrar, value: GRAM('80'),
            body: renewV2Body({ nameHash: h, numYears: 5 }) }), s.registrar)).toBe(0);

        s.bc.now = t0.expiresAt + GRACE + 1;            // past the promised silence
        expect((await nameTerm(r2, h)).live).toBe(true);
        expect(await nameOwner(r2, h)).toBe(alice.address.toString());
        expect(parseWalletRecord((await dnsresolve(r2, suffix(name))).record!).toString(),
               'this resolver still pays the seller').toBe(alice.address.toString());
        expect(await nameOwner(s.resolver, h), 'the healthy one is correct').toBe(bob.address.toString());
    });
});

// ===========================================================================
// L8 — the sentinel. The resolver defines NEVER_EXPIRES = 0 and its header says
//      "0xFFFFFFFF matches the registrar's PERMANENT_EXPIRY. Accept both" — but
//      only 0 is ever compared. A permanent name therefore carries a real,
//      finite timestamp at the resolver.
// ===========================================================================
describe('L8 · 0xFFFFFFFF is not treated as a sentinel', () => {
    it('RULED OUT: the 0xFFFFFFFF cliff is unreachable because now() is a uint32', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const name = '\u{1F48E}';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.6'),
            body: adminMintBody({ nameHash: h, emojiCount: 1, numYears: 0, owner: alice.address,
                name, content,
                signature: signAttestationV2(h, 1, content, s.signer.secretKey, 4102444800, s.registrar, s.admin.address) }) }),
            s.registrar)).toBe(0);
        await setWallet(alice, h, alice.address);
        expect(Number(await num(s.registrar, 'isPermanent', [h]))).toBe(-1);

        const t = await nameTerm(s.resolver, h);
        expect(t.expiresAt, 'stored as a finite uint32, not as the 0 sentinel').toBe(0xffffffff);

        // RULED OUT. isResolvable() computes `now < expiresAt + GRACE` in int257,
        // so the comparison would only fail at 0xFFFFFFFF + GRACE — a value
        // `blockchain.now()` (a uint32) can never reach. The last representable
        // instant still resolves, so the missing sentinel has no consequence.
        s.bc.now = 0xffffffff;
        expect((await nameTerm(s.resolver, h)).live,
               'still live at the last representable second').toBe(true);
        expect(await nameOwner(s.resolver, h)).toBe(alice.address.toString());
        expect((await dnsresolve(s.resolver, suffix(name))).record).not.toBeNull();
        expect(Number(await num(s.registrar, 'isAvailable', [h])), 'still owned').toBe(0);
    });
});
