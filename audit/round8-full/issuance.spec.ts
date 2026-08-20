// tests/_full/issuance.spec.ts
//
// Adversarial sweep, lens: ISSUANCE OUTSIDE THE NORMAL PATH — AdminMint,
// AdminImport (migration), MakePermanent, and the one-way locks.
//
// Scope note: this file only READS the built artifacts in build/*.boc.b64 via
// tests/_fixture.ts. It never rebuilds and never edits a contract.
//
// ---------------------------------------------------------------------------
// ISS-1 (the finding) · AdminImport resets syncNonce to 1. The NFT item — which
// docs/MIGRATION_RUNBOOK.md is explicit "survives untouched" across a migration
// — keeps whatever nonce it already carried. The only thing that reconciles the
// two is the mint AdminImport fires, and that mint is a NoBounce fire-and-forget
// send whose failure is invisible from the registrar.
//
// docs/LAUNCH_READINESS.md step 2 ("not optional") pulls LockHandover on the
// collection and the resolver. After that, `SetMinter` and `SetRegistrar` STAGE
// behind 48 hours instead of applying — but they still return exit 0, and
// docs/MIGRATION_RUNBOOK.md step 8 states flatly "SetMinter(v5) on the
// collection — v5 can now mint and reassign items". It cannot, for two days.
//
// Every AdminImport sent in that window returns exit 0 on the registrar while
// its mint is refused 402 by the collection. Runbook step 11 — "Re-read every
// name from v5 and diff against the snapshot" over the fields step 1 names
// (owner, expiresAt, emojiCount, isPermanent, totalNames) — PASSES on all of
// them. syncNonce is in neither list.
//
// For any name whose v4 nonce was > 1 (i.e. any name ever re-registered after a
// lapse, any auction lot or AdminMint over a lapsed name) v5 is left holding
// nonce 1 against an item holding 2+. The F-12 stale-sync guard then rejects
// EVERY SyncOwner that item will ever emit — silently, with exit 0 — so the
// registry and every resolver freeze on the imported owner for the whole
// remaining term, while the NFT trades freely. There is no repair op:
// AdminImport 405, AdminMint 434, collection-admin Mint 411, ResyncOwner no-op.
//
// The rest of the file is ground that was attacked and held; it is kept green on
// purpose so the coverage is auditable rather than asserted.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { Address, beginCell, contractAddress } from '@ton/core';
import { internal, SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    deployStack, GRAM, GRACE, YEAR, exitOf, Stack, REG_CODE, PERMANENT_EXPIRY,
} from '../_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody, adminMintBody, adminImportBody,
    makePermanentBody, lockNormalizationPolicyBody, setNormalizationPolicyBody,
    lockPricesBody, setPermanentPriceBody, lockImportsBody, renewV2Body,
    startAuctionBody, registrarV2StorageCell,
    DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
} from '../../wrappers/EmojiRegistrarV4';
import {
    setMinterBody, applyMinterBody, lockHandoverBody, transferBody, resyncOwnerBody, mintBody, announceMinterBody } from '../../wrappers/EmojiNft';
import {
    setResolverRegistrarBody, applyRegistrarBody, resolverLockHandoverBody,
    setRecordBody, walletRecordCell, CATEGORY_WALLET,
} from '../../wrappers/EmojiResolverV2';

// registrar
const ERR_NOT_ADMIN = 401, ERR_BAD_SIG = 402, ERR_NAME_TAKEN = 405;
const ERR_NOT_NAME_OWNER = 409, ERR_NAME_EXPIRED = 408, ERR_ALREADY_PERMANENT = 442;
const ERR_PERMANENT_SINGLES_ONLY = 443, ERR_NAME_UNAVAILABLE = 434;
const ERR_POLICY_LOCKED = 438, ERR_SKIN_TONE = 440, ERR_PRICES_LOCKED = 447;
const ERR_CONFUSABLE = 450, ERR_NAME_TOO_LONG = 451, ERR_BAD_IMPORT_TERM = 453;
const ERR_EMOJI_COUNT_MISMATCH = 456;
// collection / item / resolver
const COL_NOT_MINTER = 402, ITEM_STILL_VALID = 411, RES_NOT_REGISTRAR = 402;
const RES_NOT_NAME_OWNER = 403;
const HANDOVER_TIMELOCK = 172800;

let s: Stack;

// ---------- readers ----------
const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();
const bool = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBoolean();
const addrOf = async (a: Address, m: string, args: (number | bigint)[] = []) => {
    const r = await s.bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) }) as any));
    const x = r.stackReader.readAddressOpt();
    return x ? x.toString() : null;
};
const itemOwner = async (h: bigint) => {
    const r = await s.bc.runGetMethod(s.itemAddr(h), 'get_nft_data');
    r.stackReader.readBigNumber(); r.stackReader.readBigNumber(); r.stackReader.readAddress();
    const o = r.stackReader.readAddressOpt();
    return o ? o.toString() : null;
};
const itemNonce = async (h: bigint) => {
    const st = (await s.bc.runGetMethod(s.itemAddr(h), 'get_tier')).stackReader;
    st.readBigNumber();
    return Number(st.readBigNumber());
};
const itemRecord = async (h: bigint) => {
    const st = (await s.bc.runGetMethod(s.itemAddr(h), 'get_name_record')).stackReader;
    return { expiresAt: Number(st.readBigNumber()), isReserved: st.readBigNumber() !== 0n,
             withinGrace: st.readBigNumber() !== 0n };
};

// ---------- issuance helpers ----------
async function stack(fund = '3000') {
    s = await deployStack({ fund });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    return s;
}

async function register(who: SandboxContract<TreasuryContract>, name: string, salt: bigint,
                        emojiCount = 2, reg?: Address) {
    const to = reg ?? s.registrar;
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    await who.send({ to, value: GRAM('0.2'), body: commitBody(commitmentHash(h, salt, who.address)) });
    s.bc.now! += 120;
    const r = await who.send({
        to, value: GRAM('60'),
        body: revealBody({ nameHash: h, salt, emojiCount, numYears: 1, newOwner: who.address, name, content,
            signature: signAttestationV2(h, emojiCount, content, s.signer.secretKey, 4102444800, to, who.address) }),
    });
    return { h, exit: exitOf(r, to) };
}

async function adminMint(name: string, owner: Address, emojiCount: number, years: number,
                         reg?: Address, attestCount?: number) {
    const to = reg ?? s.registrar;
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    const ac = attestCount ?? emojiCount;
    const r = await s.admin.send({
        to, value: GRAM('1'),
        body: adminMintBody({ nameHash: h, emojiCount: ac, numYears: years, owner, name, content,
            signature: signAttestationV2(h, ac, content, s.signer.secretKey, 4102444800, to, s.admin.address) }),
    });
    return { h, exit: exitOf(r, to), res: r };
}

async function importName(name: string, count: number, owner: Address, expiresAt: number,
                          isPermanent = false, reg?: Address,
                          from?: SandboxContract<TreasuryContract>) {
    const to = reg ?? s.registrar;
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    const r = await (from ?? s.admin).send({
        to, value: GRAM('1'),
        body: adminImportBody({ nameHash: h, emojiCount: count, expiresAt, isPermanent, owner, name, content,
            signature: signAttestationV2(h, count, content, s.signer.secretKey, 4102444800, to, (from ?? s.admin).address) }),
    });
    return { h, exit: exitOf(r, to), res: r };
}

/** Stand up a second registrar on the SAME code and the SAME collection/resolver,
 *  the way docs/MIGRATION_RUNBOOK.md Phase B prescribes. */
async function deployV5(): Promise<Address> {
    const data = registrarV2StorageCell({
        admin: s.admin.address,
        config: {
            feeDestination: s.admin.address, signerPublicKey: s.signer.publicKey,
            nftCollection: null, prices: DEFAULT_PRICES,
            commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE,
            referralBps: 400,          // differs from v4, so this is a different address
            partners: [],
        },
        resolvers: [],
    });
    const v5 = contractAddress(0, { code: REG_CODE(), data });
    await s.bc.sendMessage(internal({ from: s.admin.address, to: v5, value: GRAM('500'),
        body: beginCell().endCell(), stateInit: { code: REG_CODE(), data } }));
    expect(exitOf(await s.admin.send({ to: v5, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) }), v5)).toBe(0);
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    expect(exitOf(await s.admin.send({ to: v5, value: GRAM('0.2'), body: addResolverBody(s.resolver) }), v5)).toBe(0);
    return v5;
}

/** A name carrying syncNonce N on v4: register, let it lapse, re-register. */
async function nameWithNonce(holder: SandboxContract<TreasuryContract>, name: string, n: number) {
    const prev = await s.bc.treasury('prevholder');
    let h = 0n;
    for (let i = 0; i < n - 1; i++) {
        h = (await register(prev, name, BigInt(1000 + i))).h;
        s.bc.now! += YEAR + GRACE + 10;
    }
    h = (await register(holder, name, BigInt(2000 + n))).h;
    expect(Number(await num(s.registrar, 'syncNonceOf', [h]))).toBe(n);
    expect(await itemNonce(h)).toBe(n);
    return h;
}

// ===========================================================================
// ISS-1 — the finding
// ===========================================================================

describe('ISS-1 · the documented v5 migration permanently divorces the NFT from the registry', () => {
    it('runbook order + LockHandover: the import reconciles clean and the name is already broken', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const v4 = s.registrar;
        const name = '\u{1F680}\u{1F319}';

        // LAUNCH_READINESS.md step 2 — "not optional"
        expect(exitOf(await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: lockHandoverBody() }), s.collection)).toBe(0);
        expect(exitOf(await s.admin.send({ to: s.resolver, value: GRAM('0.2'), body: resolverLockHandoverBody() }), s.resolver)).toBe(0);

        // an ordinary name that has been through one lapse+re-registration
        const h = await nameWithNonce(alice, name, 2);
        expect(exitOf(await alice.send({ to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) }),
            s.resolver)).toBe(0);

        // Phase A step 1 — the snapshot the runbook prescribes, field for field
        const snap = {
            owner: (await addrOf(v4, 'ownerOf', [h]))!,
            expiresAt: Number(await num(v4, 'expiryOf', [h])),
            emojiCount: Number(await num(v4, 'emojiCountOf', [h])),
            isPermanent: await bool(v4, 'isPermanent', [h]),
            totalNames: Number(await num(v4, 'totalNames')),
        };

        // Phase B steps 5-9
        const v5 = await deployV5();
        const sm = await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(v5) });
        const sr = await s.admin.send({ to: s.resolver, value: GRAM('0.2'), body: setResolverRegistrarBody(v5) });
        expect(exitOf(sm, s.collection), 'SetMinter reports success').toBe(0);
        expect(exitOf(sr, s.resolver), 'SetRegistrar reports success').toBe(0);
        // ...but runbook step 8's claim ("v5 can now mint") is false for 48h
        expect((await s.bc.runGetMethod(s.collection, 'get_collection_data')) !== null).toBe(true);

        // Phase C step 10 — the import
        const imp = await importName(name, snap.emojiCount, Address.parse(snap.owner),
                                     snap.expiresAt, snap.isPermanent, v5);
        expect(imp.exit, 'the registrar accepts the import').toBe(0);
        expect(exitOf(imp.res, s.collection), 'the mint is refused by the collection').toBe(COL_NOT_MINTER);
        expect(exitOf(imp.res, s.resolver), 'the sync is refused by the resolver').toBe(RES_NOT_REGISTRAR);

        // Phase C step 11 — "Re-read every name from v5 and diff against the snapshot"
        expect(await addrOf(v5, 'ownerOf', [h])).toBe(snap.owner);
        expect(Number(await num(v5, 'expiryOf', [h]))).toBe(snap.expiresAt);
        expect(Number(await num(v5, 'emojiCountOf', [h]))).toBe(snap.emojiCount);
        expect(await bool(v5, 'isPermanent', [h])).toBe(snap.isPermanent);
        expect(Number(await num(v5, 'totalNames'))).toBe(snap.totalNames);
        // the reconcile passes on every field it is told to check, and the one
        // field it is not told to check is already wrong and unfixable
        expect(Number(await num(v5, 'syncNonceOf', [h]))).toBe(1);
        expect(await itemNonce(h)).toBe(2);

        // 48h later the staged authority lands, permissionlessly
        s.bc.now! += HANDOVER_TIMELOCK + 10;
        expect(exitOf(await bob.send({ to: s.collection, value: GRAM('0.2'), body: applyMinterBody() }), s.collection)).toBe(0);
        expect(exitOf(await bob.send({ to: s.resolver, value: GRAM('0.2'), body: applyRegistrarBody() }), s.resolver)).toBe(0);

        // ---- the consequence: alice sells the NFT and keeps the name ----
        const sale = await alice.send({ to: s.itemAddr(h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
        expect(exitOf(sale, s.itemAddr(h)), 'the NFT really transfers').toBe(0);
        expect(exitOf(sale, s.collection)).toBe(0);
        expect(exitOf(sale, v5), 'and the registrar reports SUCCESS on the relay it discards').toBe(0);

        expect(await itemOwner(h)).toBe(bob.address.toString());
        expect(await addrOf(v5, 'ownerOf', [h]), 'registry frozen on the seller').toBe(alice.address.toString());
        expect(await addrOf(s.resolver, 'name_owner', [h]), 'resolver frozen on the seller')
            .toBe(alice.address.toString());

        // the seller keeps write access to what the name points at; the buyer has none
        expect(exitOf(await alice.send({ to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) }),
            s.resolver), 'seller can still re-point the name').toBe(0);
        expect(exitOf(await bob.send({ to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(bob.address) }) }),
            s.resolver), 'buyer of the NFT cannot').toBe(RES_NOT_NAME_OWNER);
    }, 120000);

    it('there is no repair op — every door is shut', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const name = '\u{1F680}\u{1F319}';
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: lockHandoverBody() });

        const h = await nameWithNonce(alice, name, 2);
        const snapExpiry = Number(await num(s.registrar, 'expiryOf', [h]));
        const v5 = await deployV5();
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(v5) });
        expect((await importName(name, 2, alice.address, snapExpiry, false, v5)).exit).toBe(0);
        s.bc.now! += HANDOVER_TIMELOCK + 10;
        await bob.send({ to: s.collection, value: GRAM('0.2'), body: applyMinterBody() });
        expect(Number(await num(v5, 'syncNonceOf', [h]))).toBe(1);
        expect(await itemNonce(h)).toBe(2);

        // 1. the permissionless heal is a no-op — exit 0, nothing changes
        const heal = await bob.send({ to: s.itemAddr(h), value: GRAM('0.5'), body: resyncOwnerBody() });
        expect(exitOf(heal, s.itemAddr(h))).toBe(0);
        expect(exitOf(heal, v5)).toBe(0);
        expect(await itemNonce(h)).toBe(2);
        expect(Number(await num(v5, 'syncNonceOf', [h]))).toBe(1);

        // 2. re-importing is refused: import may only ever CREATE
        expect((await importName(name, 2, alice.address, snapExpiry, false, v5)).exit).toBe(ERR_NAME_TAKEN);
        // 3. AdminMint is refused: the name is live
        expect((await adminMint(name, alice.address, 2, 1, v5)).exit).toBe(ERR_NAME_UNAVAILABLE);
        // 4. the collection admin cannot rewrite the item either — it is still
        //    inside its term, so the non-authoritative guard refuses
        const fix = await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash: h, owner: alice.address, expiresAt: snapExpiry, isReserved: false,
                             emojiCount: 2, syncNonce: 1, individualContent: uriSuffixCell(name) }) });
        expect(exitOf(fix, s.collection)).toBe(0);
        expect(exitOf(fix, s.itemAddr(h)), 'item refuses a non-authoritative reassign').toBe(ITEM_STILL_VALID);
        expect(await itemNonce(h)).toBe(2);

        // 5. and paying to renew keeps the term — so the divorce lasts as long
        //    as the holder keeps paying for it
        expect(exitOf(await alice.send({ to: v5, value: GRAM('30'),
            body: renewV2Body({ nameHash: h, numYears: 1 }) }), v5)).toBe(0);
        expect(Number(await num(v5, 'syncNonceOf', [h]))).toBe(1);
        expect(await itemNonce(h)).toBe(2);
    }, 120000);

    it('CONTROL · the same migration in the same order is CLEAN when the mint lands', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const name = '\u{1F680}\u{1F319}';
        // handover NOT locked -> SetMinter/SetRegistrar apply immediately, which
        // is the only configuration in which runbook step 8 is true as written
        const h = await nameWithNonce(alice, name, 2);
        const snapExpiry = Number(await num(s.registrar, 'expiryOf', [h]));
        const v5 = await deployV5();
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(v5) });
        await s.admin.send({ to: s.resolver, value: GRAM('0.2'), body: setResolverRegistrarBody(v5) });

        const imp = await importName(name, 2, alice.address, snapExpiry, false, v5);
        expect(imp.exit).toBe(0);
        expect(exitOf(imp.res, s.collection), 'this time the mint lands').toBe(0);
        expect(Number(await num(v5, 'syncNonceOf', [h]))).toBe(1);
        expect(await itemNonce(h), 'the mint rewrites the item nonce, so they agree').toBe(1);

        const sale = await alice.send({ to: s.itemAddr(h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
        expect(exitOf(sale, s.itemAddr(h))).toBe(0);
        expect(await addrOf(v5, 'ownerOf', [h])).toBe(bob.address.toString());
        expect(await addrOf(s.resolver, 'name_owner', [h])).toBe(bob.address.toString());
    }, 120000);

    it('CONTROL · a never-re-registered name survives the SAME mis-timing by luck alone', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const name = '\u{1F48E}\u{1F31F}';
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: lockHandoverBody() });
        await s.admin.send({ to: s.resolver, value: GRAM('0.2'), body: resolverLockHandoverBody() });

        const { h } = await register(alice, name, 77n);
        expect(Number(await num(s.registrar, 'syncNonceOf', [h])), 'first issuance -> nonce 1').toBe(1);
        const snapExpiry = Number(await num(s.registrar, 'expiryOf', [h]));

        const v5 = await deployV5();
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(v5) });
        await s.admin.send({ to: s.resolver, value: GRAM('0.2'), body: setResolverRegistrarBody(v5) });
        const imp = await importName(name, 2, alice.address, snapExpiry, false, v5);
        expect(imp.exit).toBe(0);
        expect(exitOf(imp.res, s.collection), 'the mint is refused here too').toBe(COL_NOT_MINTER);

        s.bc.now! += HANDOVER_TIMELOCK + 10;
        await bob.send({ to: s.collection, value: GRAM('0.2'), body: applyMinterBody() });
        await bob.send({ to: s.resolver, value: GRAM('0.2'), body: applyRegistrarBody() });

        // 1 == 1, so this one happens to work. The failure is invisible on this
        // name and fatal on the one next to it in the same batch.
        expect(await itemNonce(h)).toBe(1);
        const sale = await alice.send({ to: s.itemAddr(h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
        expect(exitOf(sale, s.itemAddr(h))).toBe(0);
        expect(await addrOf(v5, 'ownerOf', [h])).toBe(bob.address.toString());
    }, 120000);
});

// ===========================================================================
// ISS-2 — a one-way lock pulled over an unset value
// ===========================================================================

describe('ISS-2 · LockNormalizationPolicy freezes the UNSET hash, forever', () => {
    it('the deploy default is 0 and the lock will happily immortalise it', async () => {
        await stack();
        // the wrapper's own default — pricesCell(p, policyHash = 0n)
        const before = await s.bc.runGetMethod(s.registrar, 'normalizationPolicy');
        expect(before.stackReader.readBigNumber(), 'nothing published yet').toBe(0n);
        expect(before.stackReader.readBoolean()).toBe(false);

        // LockNormalizationPolicy carries no "is anything published?" guard
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: lockNormalizationPolicyBody() }), s.registrar)).toBe(0);

        const after = await s.bc.runGetMethod(s.registrar, 'normalizationPolicy');
        expect(after.stackReader.readBigNumber()).toBe(0n);
        expect(after.stackReader.readBoolean(), 'reads as a committed ruleset').toBe(true);

        // and it can never be published now
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: setNormalizationPolicyBody(0xdeadbeefn) }), s.registrar)).toBe(ERR_POLICY_LOCKED);
        const fin = await s.bc.runGetMethod(s.registrar, 'normalizationPolicy');
        expect(fin.stackReader.readBigNumber()).toBe(0n);

        // registration still works, signed against the null policy — so nothing
        // ever surfaces the mistake operationally
        const alice = await s.bc.treasury('alice');
        expect((await register(alice, '\u{1F680}\u{1F319}', 5n)).exit).toBe(0);
    });

    it('the control V7-29 exists for is gone: a policy change can no longer kill outstanding attestations', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');

        // sane operator: publish, THEN lock. Attestations are bound to the hash.
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: setNormalizationPolicyBody(0xabc123n) }), s.registrar)).toBe(0);
        const name = '\u{1F3A8}\u{1F3AD}';
        const h = regNameHash(name), content = uriSuffixCell(name);
        // a signature produced under the OLD (0) policy is now dead
        const stale = await s.admin.send({ to: s.registrar, value: GRAM('1'),
            body: adminMintBody({ nameHash: h, emojiCount: 2, numYears: 1, owner: alice.address, name, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, 4102444800, s.registrar, s.admin.address, 0n) }) });
        expect(exitOf(stale, s.registrar), 'policy rotation revokes old attestations').toBe(ERR_BAD_SIG);
        const fresh = await s.admin.send({ to: s.registrar, value: GRAM('1'),
            body: adminMintBody({ nameHash: h, emojiCount: 2, numYears: 1, owner: alice.address, name, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, 4102444800, s.registrar, s.admin.address, 0xabc123n) }) });
        expect(exitOf(fresh, s.registrar)).toBe(0);

        // in the locked-at-zero deployment that revocation lever does not exist:
        // every attestation ever signed stays valid for the life of the contract
        s = await deployStack({ fund: '500' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: lockNormalizationPolicyBody() });
        const carol = await s.bc.treasury('carol');
        const n2 = '\u{1F30A}\u{1F40B}', h2 = regNameHash(n2), c2 = uriSuffixCell(n2);
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('1'),
            body: adminMintBody({ nameHash: h2, emojiCount: 2, numYears: 1, owner: carol.address, name: n2, content: c2,
                signature: signAttestationV2(h2, 2, c2, s.signer.secretKey, 4102444800, s.registrar, s.admin.address, 0n) }) }),
            s.registrar)).toBe(0);
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: setNormalizationPolicyBody(0xabc123n) }), s.registrar)).toBe(ERR_POLICY_LOCKED);
    });
});

// ===========================================================================
// Attacked and held — kept green so the coverage is auditable
// ===========================================================================

describe('held · the admin issuance paths carry the SAME namespace bounds as Reveal', () => {
    it('confusables, skin tones, byte budget and the attested tier all bind AdminMint and AdminImport', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const later = s.bc.now! + YEAR;

        // a name whose bytes exceed the TEP-81 budget (5 x 25-byte ZWJ family = 125)
        const long = '\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}'.repeat(5);
        expect(Buffer.from(long, 'utf-8').length).toBeGreaterThan(111);
        expect((await adminMint(long, alice.address, 5, 1)).exit).toBe(ERR_NAME_TOO_LONG);
        expect((await importName(long, 5, alice.address, later)).exit).toBe(ERR_NAME_TOO_LONG);

        // confusable + skin tone, on both admin doors
        expect((await adminMint('\u{1F641}\u{1F641}', alice.address, 2, 1)).exit).toBe(ERR_CONFUSABLE);
        expect((await importName('\u{1F641}\u{1F641}', 2, alice.address, later)).exit).toBe(ERR_CONFUSABLE);
        expect((await adminMint('\u{1F44D}\u{1F3FD}\u{1F44D}\u{1F3FD}', alice.address, 2, 1)).exit).toBe(ERR_SKIN_TONE);
        expect((await importName('\u{1F44D}\u{1F3FD}\u{1F44D}\u{1F3FD}', 2, alice.address, later)).exit).toBe(ERR_SKIN_TONE);

        // a lie about the tier is refused even with a valid signature over the lie
        expect((await adminMint('\u{1F680}\u{1F319}', alice.address, 2, 1, undefined, 3)).exit)
            .toBe(ERR_EMOJI_COUNT_MISMATCH);
        const h = regNameHash('\u{1F984}'), c = uriSuffixCell('\u{1F984}');
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('1'),
            body: adminImportBody({ nameHash: h, emojiCount: 2, expiresAt: later, isPermanent: false,
                owner: alice.address, name: '\u{1F984}', content: c,
                signature: signAttestationV2(h, 2, c, s.signer.secretKey, 4102444800, s.registrar, s.admin.address) }) }),
            s.registrar), 'a single cannot be smuggled in as tier 2').toBe(ERR_EMOJI_COUNT_MISMATCH);
    }, 60000);

    it('neither door can collide with, resurrect or out-bound a live name', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const name = '\u{1F525}\u{1F40D}';
        const { h } = await register(alice, name, 42n);

        // live name
        expect((await adminMint(name, bob.address, 2, 1)).exit).toBe(ERR_NAME_UNAVAILABLE);
        expect((await importName(name, 2, bob.address, s.bc.now! + YEAR)).exit).toBe(ERR_NAME_TAKEN);
        // in grace
        s.bc.now! += YEAR + 10;
        expect(await bool(s.registrar, 'inGracePeriod', [h])).toBe(true);
        expect((await adminMint(name, bob.address, 2, 1)).exit).toBe(ERR_NAME_UNAVAILABLE);
        expect((await importName(name, 2, bob.address, s.bc.now! + YEAR)).exit).toBe(ERR_NAME_TAKEN);
        expect(await addrOf(s.registrar, 'ownerOf', [h])).toBe(alice.address.toString());
        // past grace: AdminMint may re-issue, AdminImport still may not
        s.bc.now! += GRACE;
        expect((await importName(name, 2, bob.address, s.bc.now! + YEAR)).exit).toBe(ERR_NAME_TAKEN);
        expect((await adminMint(name, bob.address, 2, 1)).exit).toBe(0);
        expect(await addrOf(s.registrar, 'ownerOf', [h])).toBe(bob.address.toString());
        expect(await itemOwner(h)).toBe(bob.address.toString());
        expect(await addrOf(s.resolver, 'name_owner', [h])).toBe(bob.address.toString());
    }, 60000);

    it('permanence cannot be faked one below the sentinel, nor granted past the horizon', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const horizon = Number(await num(s.registrar, 'maxTotalTerm'));

        // R7-3's class: no non-permanent record may carry PERMANENT_EXPIRY, and
        // nothing just under it slips through the term bound either
        for (const e of [PERMANENT_EXPIRY, PERMANENT_EXPIRY - 1, s.bc.now! + horizon + 1]) {
            expect((await importName('\u{1F3AF}\u{1F3AA}', 2, alice.address, e)).exit).toBe(ERR_BAD_IMPORT_TERM);
        }
        // the honest permanent import writes BOTH the flag and the sentinel
        const { h, exit } = await importName('\u{1F451}', 1, alice.address, 0, true);
        expect(exit).toBe(0);
        expect(await bool(s.registrar, 'isPermanent', [h])).toBe(true);
        expect(Number(await num(s.registrar, 'expiryOf', [h]))).toBe(PERMANENT_EXPIRY);
        expect(await bool(s.registrar, 'isAvailable', [h])).toBe(false);
        expect(await bool(s.registrar, 'inGracePeriod', [h])).toBe(false);
        expect((await itemRecord(h)).expiresAt).toBe(PERMANENT_EXPIRY);
        // and a permanent name is out of reach of every issuance path forever
        s.bc.now! += 9 * YEAR;
        expect((await adminMint('\u{1F451}', alice.address, 1, 1)).exit).toBe(ERR_NAME_UNAVAILABLE);
        expect((await importName('\u{1F451}', 1, alice.address, s.bc.now! + YEAR)).exit).toBe(ERR_NAME_TAKEN);
    }, 60000);
});

describe('held · MakePermanent', () => {
    it('is owner-only, singles-only, once-only, and dead past grace', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const mallory = await s.bc.treasury('mallory');

        const single = await adminMint('\u{1F984}', alice.address, 1, 1);
        expect(single.exit).toBe(0);
        const pair = await adminMint('\u{1F680}\u{1F319}', alice.address, 2, 1);
        expect(pair.exit).toBe(0);

        expect(exitOf(await mallory.send({ to: s.registrar, value: GRAM('1100'),
            body: makePermanentBody(single.h) }), s.registrar)).toBe(ERR_NOT_NAME_OWNER);
        expect(exitOf(await alice.send({ to: s.registrar, value: GRAM('1100'),
            body: makePermanentBody(pair.h) }), s.registrar)).toBe(ERR_PERMANENT_SINGLES_ONLY);
        expect(await bool(s.registrar, 'isPermanent', [single.h])).toBe(false);

        expect(exitOf(await alice.send({ to: s.registrar, value: GRAM('1100'),
            body: makePermanentBody(single.h) }), s.registrar)).toBe(0);
        expect(exitOf(await alice.send({ to: s.registrar, value: GRAM('1100'),
            body: makePermanentBody(single.h) }), s.registrar)).toBe(ERR_ALREADY_PERMANENT);

        // a fully lapsed single cannot be bought into permanence by its old holder
        const other = await adminMint('\u{1F996}', alice.address, 1, 1);
        s.bc.now! += YEAR + GRACE + 1;
        expect(exitOf(await alice.send({ to: s.registrar, value: GRAM('1100'),
            body: makePermanentBody(other.h) }), s.registrar)).toBe(ERR_NAME_EXPIRED);
    }, 60000);

    it('applied inside grace, all three contracts follow and the name really is saved', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const { h } = await adminMint('\u{1F984}', alice.address, 1, 1);
        const exp = Number(await num(s.registrar, 'expiryOf', [h]));

        s.bc.now = exp + GRACE - 5;                 // the last seconds of grace
        expect(await bool(s.registrar, 'inGracePeriod', [h])).toBe(true);
        expect(exitOf(await alice.send({ to: s.registrar, value: GRAM('1100'),
            body: makePermanentBody(h) }), s.registrar)).toBe(0);

        s.bc.now = exp + GRACE + 60;                // past the ORIGINAL release point
        expect(await bool(s.registrar, 'isPermanent', [h])).toBe(true);
        expect(await bool(s.registrar, 'isAvailable', [h])).toBe(false);
        expect(Number(await num(s.registrar, 'expiryOf', [h]))).toBe(PERMANENT_EXPIRY);
        expect((await itemRecord(h)).expiresAt).toBe(PERMANENT_EXPIRY);
        expect((await itemRecord(h)).withinGrace).toBe(true);
        expect(await addrOf(s.resolver, 'name_owner', [h])).toBe(alice.address.toString());
        // renewal is refused (nothing to renew) and re-issuance is impossible
        expect(exitOf(await alice.send({ to: s.registrar, value: GRAM('100'),
            body: renewV2Body({ nameHash: h, numYears: 1 }) }), s.registrar)).toBe(ERR_ALREADY_PERMANENT);
        expect((await adminMint('\u{1F984}', alice.address, 1, 1)).exit).toBe(ERR_NAME_UNAVAILABLE);
    }, 60000);
});

describe('held · the other one-way locks', () => {
    it('LockPrices and LockImports are one-way and cover what they claim', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        expect(Number(await num(s.registrar, 'permanentPrice'))).toBe(1000000000000);

        expect(exitOf(await alice.send({ to: s.registrar, value: GRAM('0.1'), body: lockPricesBody() }),
                      s.registrar), 'admin-only').toBe(ERR_NOT_ADMIN);
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: lockPricesBody() }),
                      s.registrar)).toBe(0);
        expect(await bool(s.registrar, 'pricesLocked')).toBe(true);
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: setPermanentPriceBody(250000000000n) }), s.registrar)).toBe(ERR_PRICES_LOCKED);
        expect(Number(await num(s.registrar, 'permanentPrice'))).toBe(1000000000000);

        // locking prices does not close any issuance door
        expect((await register(alice, '\u{1F308}✨', 9n)).exit).toBe(0);
        expect((await importName('\u{1F41D}\u{1F36F}', 2, alice.address, s.bc.now! + YEAR)).exit).toBe(0);
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: lockImportsBody() }),
                      s.registrar)).toBe(0);
        expect(await bool(s.registrar, 'importsLocked')).toBe(true);
        expect((await importName('\u{1F30A}\u{1F40B}', 2, alice.address, s.bc.now! + YEAR)).exit).toBe(452);
        expect((await adminMint('\u{1F30A}\u{1F40B}', alice.address, 2, 1)).exit,
               'AdminMint is deliberately NOT covered by LockImports').toBe(0);
    }, 60000);
});
