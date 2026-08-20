// tests/_full/ops.spec.ts
//
// Adversarial sweep, lens: THE DEPLOYMENT SEQUENCE AND THE BOOTSTRAP WINDOWS.
// docs/LAUNCH_READINESS.md "Deployment sequence" (steps 1-9) is treated as the
// spec; this file attacks the gaps BETWEEN the steps and checks each prescribed
// step against the built artifacts in build/*.boc.b64.
//
// Read-only against the build. Never rebuilds, never edits a contract.
//
// ---------------------------------------------------------------------------
// OPS-1 (the finding). Step 4 is `ReserveBatch` the 33. That op does not exist
// in emoji_registrar_v4 — docs/BUSINESS_CROSSREF.md records that the whole
// reservation apparatus (`ReserveBatch`, `SetReservationNote`, `ReleaseReserved`,
// `isReserved`) was REMOVED from the registrar. It was not removed from the NFT
// layer: `isReserved` still lives on the item, is still settable by the
// collection admin's Mint, still makes the item permanently NON-TRANSFERABLE
// (403), and R7-5 pinned it so it can ONLY be written while owner == null.
//
// So the only mechanism that still implements step 4 is a one-way poison. Seed
// a foundation reservation the documented way (tests/EmojiNft.spec.ts case 9),
// then deliver that name to a buyer through the registrar — AdminMint, or an
// auction settle, the two doors LAUNCH_READINESS names for singles — and the
// buyer receives an NFT they can never transfer. Nothing clears the flag:
// owner never returns to null, so `isReserved` is frozen true for the life of
// the item, and `ReleaseReserved` (the op docs/SINGLES_AUCTION_ADMINMINT.md
// says fixes exactly this, and which LAUNCH_READINESS blocking item 5 still
// lists as a live admin power) is gone.
//
// The registrar shows nothing wrong: it has no isReserved field at all, so
// ownerOf/expiryOf/isPermanent all read normal and the front end reads normal.
//
// OPS-2. Step 1's wiring list omits `SetResolver` on the collection. The R8-1
// DNS pointer defaults to the ADMIN address (wrappers/EmojiNft.ts
// `c.resolver ?? c.admin`), so a stack wired exactly as step 1 prescribes
// answers every `dnsresolve` with a dns_next_resolver pointing at the
// deployer's WALLET. Every name in the zone is unresolvable through the one
// address the R8-1 note says five of five TON zones and six integrations use.
// Step 2 then locks the pointer behind 48 hours.
//
// OPS-3. Step 9 prescribes `LockMaxEmojiCount()`. V7-34 already established
// MAX_EMOJI_COUNT is an immutable code constant with no setter; the op does not
// exist and the message is rejected 0xffff.
//
// The rest of the file is ground that was attacked and HELD. It is kept green
// on purpose so the coverage is auditable rather than asserted.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    deployStack, GRAM, GRACE, YEAR, exitOf, Stack, PERMANENT_EXPIRY,
} from '../_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody, adminMintBody, adminImportBody,
    startAuctionBody, placeBidBody, settleAuctionBody, renewV2Body,
    setNormalizationPolicyBody, lockNormalizationPolicyBody, setFirstYearPriceBody,
    MIN_AUCTION_START_BID,
} from '../../wrappers/EmojiRegistrarV4';
import {
    mintBody, snakeCell, setMinterBody, applyMinterBody, changeAdminBody,
    acceptAdminBody, lockHandoverBody, setResolverBody, applyResolverBody,
    transferBody, resyncOwnerBody, updateExpiryBody, itemAddress, announceMinterBody } from '../../wrappers/EmojiNft';
import {
    setResolverRegistrarBody, applyRegistrarBody, resolverLockHandoverBody,
    resolverChangeAdminBody,
} from '../../wrappers/EmojiResolverV2';

const TAG_NEXT_RESOLVER = 0xba93;
const HANDOVER_TIMELOCK = 172800;   // 48h, fixed on collection AND resolver

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;
let mallory: SandboxContract<TreasuryContract>;
let foundation: SandboxContract<TreasuryContract>;

// --------------------------------------------------------------------------
// helpers
// --------------------------------------------------------------------------

/** LAUNCH_READINESS step 1, VERBATIM. Nothing else. */
async function wireStep1() {
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(s.registrar) });
    await s.admin.send({ to: s.resolver, value: GRAM('0.2'), body: setResolverRegistrarBody(s.registrar) });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
}

/** Step 1 plus the pointer step 1 forgets. */
async function wireStep1Complete() {
    await wireStep1();
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(s.resolver) });
}

/** LAUNCH_READINESS step 2. */
async function lockStep2() {
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: lockHandoverBody() });
    await s.admin.send({ to: s.resolver, value: GRAM('0.1'), body: resolverLockHandoverBody() });
}

async function itemData(at: Address) {
    const r = await s.bc.runGetMethod(at, 'get_name_data', []);
    const sr = r.stackReader;
    return {
        index: sr.readBigNumber(),
        owner: sr.readAddressOpt(),
        expiresAt: sr.readNumber(),
        emojiCount: sr.readNumber(),
        isReserved: sr.readBoolean(),
    };
}

async function regOwner(h: bigint): Promise<Address | null> {
    const r = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]);
    if (r.exitCode !== 0) return null;
    return r.stackReader.readAddressOpt();
}

async function isDeployed(a: Address) {
    const c = await s.bc.getContract(a);
    return c.accountState?.type === 'active';
}

/** raw dnsresolve against any address; -1 bits means the get method blew up. */
async function ask(at: Address, bytes: Buffer, category: bigint = 0n) {
    let r: any;
    try {
        r = await s.bc.runGetMethod(at, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeBuffer(bytes).endCell() } as any,
            { type: 'int', value: category } as any,
        ]);
    } catch (e) {
        return { bits: -1, data: null as Cell | null, exit: -1 };
    }
    if (r.exitCode !== 0) return { bits: -1, data: null as Cell | null, exit: r.exitCode };
    const e: any = r.stack[1];
    return { bits: Number((r.stack[0] as any).value), data: (e?.type === 'cell' ? e.cell : null), exit: 0 };
}

function nextResolverOf(c: Cell | null): Address | null {
    if (!c) return null;
    const p = c.beginParse();
    if (p.remainingBits < 16) return null;
    if (p.loadUint(16) !== TAG_NEXT_RESOLVER) return null;
    return p.loadAddress();
}

async function collectionResolver() {
    const r = await s.bc.runGetMethod(s.collection, 'collection_resolver', []);
    const sr = r.stackReader;
    return { resolver: sr.readAddress(), pending: sr.readAddressOpt(), at: sr.readNumber() };
}

/** full public registration (commit -> reveal) */
async function buy(who: SandboxContract<TreasuryContract>, name: string, emojiCount: number,
                   owner?: Address, years = 1) {
    const nameHash = regNameHash(name);
    const salt = 0x51a17n;
    const content = uriSuffixCell(name);
    await who.send({ to: s.registrar, value: GRAM('0.2'),
        body: commitBody(commitmentHash(nameHash, salt, who.address)) });
    s.bc.now! += 120;
    const r = await who.send({ to: s.registrar, value: GRAM('400'),
        body: revealBody({
            nameHash, salt, emojiCount, numYears: years,
            newOwner: owner ?? who.address, name, content,
            signature: signAttestationV2(nameHash, emojiCount, content, s.signer.secretKey,
                                         4102444800, s.registrar, who.address),
        }) });
    return { nameHash, res: r, exit: exitOf(r, s.registrar) };
}

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    bob = await s.bc.treasury('bob');
    mallory = await s.bc.treasury('mallory');
    foundation = await s.bc.treasury('foundation');
});

// ===========================================================================
// OPS-1  STEP 4 — "ReserveBatch the 33"
// ===========================================================================
describe('OPS-1  the reservation step of the deploy sequence is a one-way poison', () => {

    it('the registrar has NO reservation op: nothing it issues is ever isReserved', async () => {
        await wireStep1Complete();

        // every issuance door the registrar owns, on four different names
        const pub = await buy(alice, '\u{1F680}\u{1F319}', 2);
        expect(pub.exit).toBe(0);

        const n2 = '\u{1F48E}', h2 = regNameHash(n2), c2 = uriSuffixCell(n2);
        await s.admin.send({ to: s.registrar, value: GRAM('0.5'), body: adminMintBody({
            nameHash: h2, emojiCount: 1, numYears: 0, owner: alice.address, name: n2, content: c2,
            signature: signAttestationV2(h2, 1, c2, s.signer.secretKey, 4102444800, s.registrar, s.admin.address) }) });

        const n3 = '\u{1F30A}\u{1F40B}', h3 = regNameHash(n3), c3 = uriSuffixCell(n3);
        await s.admin.send({ to: s.registrar, value: GRAM('0.5'), body: adminImportBody({
            nameHash: h3, emojiCount: 2, expiresAt: s.bc.now! + YEAR, owner: alice.address,
            name: n3, content: c3,
            signature: signAttestationV2(h3, 2, c3, s.signer.secretKey, 4102444800, s.registrar, s.admin.address) }) });

        for (const h of [pub.nameHash, h2, h3]) {
            const d = await itemData(s.itemAddr(h));
            expect(d.isReserved, 'sendMint hardcodes isReserved: false on every path').toBe(false);
        }

        // and the two ops LAUNCH_READINESS still names are gone from the union.
        // The registrar's `else` arm RETURNS instead of throwing, so the deleted
        // step reports SUCCESS: exit 0, gas burned, nothing done.
        for (const [label, op] of [['ReserveBatch (step 4)', 0x00000046],
                                   ['ReleaseReserved (blocking item 5)', 0x00000047]] as [string, number][]) {
            const r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
                body: beginCell().storeUint(op, 32).storeUint(0, 64).storeUint(regNameHash('\u{1F48E}'), 256).endCell() });
            expect(exitOf(r, s.registrar), `${label} looks like it worked`).toBe(0);
        }
        // the other three contracts all raise 0xffff on an unknown opcode; only
        // the registrar swallows it.
        for (const [label, to] of [['collection', s.collection], ['resolver', s.resolver]] as [string, Address][]) {
            const r = await s.admin.send({ to, value: GRAM('0.2'),
                body: beginCell().storeUint(0x00000046, 32).storeUint(0, 64).endCell() });
            expect(exitOf(r, to), label).toBe(0xffff);
        }
    });

    it('THE FINDING: a seeded reservation delivered through the registrar is a permanently non-transferable NFT', async () => {
        await wireStep1Complete();

        // ---- step 4, executed the only way the contracts still allow ----
        // The documented foundation-seeding path: collection admin Mint,
        // expiresAt = 0 (never expires), isReserved = true, "coming soon" note.
        // This is verbatim tests/EmojiNft.spec.ts case 9 and the path the item
        // contract's own R7-5 / V7-17 comments bless.
        const name = '\u{1F48E}';                       // 💎 — a grail single
        const h = regNameHash(name);
        const note = snakeCell('reserved for a great game and app, coming soon!');
        const seed = await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash: h, owner: foundation.address, expiresAt: 0,
                             isReserved: true, emojiCount: 1, syncNonce: 1,
                             individualContent: note }) });
        expect(exitOf(seed, s.collection)).toBe(0);
        expect((await itemData(s.itemAddr(h))).isReserved).toBe(true);

        // ---- the drop: the registrar delivers the single to a buyer ----
        // LAUNCH_READINESS: "AdminMint, StartAuction and ReleaseReserved issue
        // namespace inventory". The registrar knows nothing about the item, so
        // assertAvailableForIssue passes and the mint is `authoritative`.
        const content = uriSuffixCell(name);
        const mint = await s.admin.send({ to: s.registrar, value: GRAM('0.5'), body: adminMintBody({
            nameHash: h, emojiCount: 1, numYears: 0, owner: alice.address, name, content,
            signature: signAttestationV2(h, 1, content, s.signer.secretKey, 4102444800, s.registrar, s.admin.address) }) });
        expect(exitOf(mint, s.registrar), 'the registrar sees a clean issuance').toBe(0);

        // registry of record: alice owns a permanent grail. Nothing looks wrong.
        expect((await regOwner(h))!.toString()).toBe(alice.address.toString());
        const perm = await s.bc.runGetMethod(s.registrar, 'isPermanent', [{ type: 'int', value: h } as any]);
        expect(perm.stackReader.readBoolean()).toBe(true);

        // the item followed the mint...
        const d = await itemData(s.itemAddr(h));
        expect(d.owner!.toString(), 'the NFT really is hers').toBe(alice.address.toString());
        expect(d.expiresAt).toBe(PERMANENT_EXPIRY);
        // ...and kept the flag. R7-5 pinned isReserved at first init, and the
        // first init was the foundation seed.
        expect(d.isReserved, 'the reservation survived the sale').toBe(true);

        // ---- the consequence ----
        const t = await alice.send({ to: s.itemAddr(h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address }) });
        expect(exitOf(t, s.itemAddr(h)), 'ERR_RESERVED — she can never sell it').toBe(403);
        expect((await itemData(s.itemAddr(h))).owner!.toString()).toBe(alice.address.toString());

        // ---- and no message anywhere clears it ----
        // (a) collection admin re-mint with isReserved: false — R7-5 refuses to
        //     write the flag while owner != null, which is now forever.
        const clear = await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash: h, owner: alice.address, expiresAt: s.bc.now! + YEAR,
                             isReserved: false, emojiCount: 1, syncNonce: 2,
                             individualContent: content }) });
        expect(exitOf(clear, s.itemAddr(h))).toBe(0);
        expect((await itemData(s.itemAddr(h))).isReserved, 'still reserved').toBe(true);

        // (b) the registrar refuses to re-issue a permanent name at all
        const again = await s.admin.send({ to: s.registrar, value: GRAM('0.5'), body: adminMintBody({
            nameHash: h, emojiCount: 1, numYears: 0, owner: alice.address, name, content,
            signature: signAttestationV2(h, 1, content, s.signer.secretKey, 4102444800, s.registrar, s.admin.address) }) });
        expect(exitOf(again, s.registrar), 'ERR_NAME_UNAVAILABLE').toBe(434);

        // (c) ten years later, still reserved, still untransferable
        s.bc.now! += 10 * YEAR + GRACE;
        expect((await itemData(s.itemAddr(h))).isReserved).toBe(true);
        const t2 = await alice.send({ to: s.itemAddr(h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address }) });
        expect(exitOf(t2, s.itemAddr(h))).toBe(403);
    });

    it('the same poison lands on an AUCTION winner, who paid 300+ GRAM for it', async () => {
        await wireStep1Complete();
        const name = '\u{1F451}';                       // 👑
        const h = regNameHash(name);
        const content = uriSuffixCell(name);

        // step 4: seed the reservation
        await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash: h, owner: foundation.address, expiresAt: 0,
                             isReserved: true, emojiCount: 1, syncNonce: 1,
                             individualContent: snakeCell('reserved') }) });

        // the drop
        const st = await s.admin.send({ to: s.registrar, value: GRAM('0.5'), body: startAuctionBody({
            nameHash: h, emojiCount: 1, numYears: 1, startBid: MIN_AUCTION_START_BID,
            duration: 129600, name, content,
            signature: signAttestationV2(h, 1, content, s.signer.secretKey, 4102444800, s.registrar, s.admin.address) }) });
        expect(exitOf(st, s.registrar)).toBe(0);

        const bid = MIN_AUCTION_START_BID;
        const paidBefore = (await s.bc.getContract(alice.address)).balance;
        await alice.send({ to: s.registrar, value: bid + GRAM('1'), body: placeBidBody(h) });
        s.bc.now! += 129600 + 10;
        const settle = await bob.send({ to: s.registrar, value: GRAM('1'), body: settleAuctionBody(h) });
        expect(exitOf(settle, s.registrar)).toBe(0);
        const paidAfter = (await s.bc.getContract(alice.address)).balance;
        expect(paidBefore - paidAfter, 'she really paid').toBeGreaterThan(bid);

        expect((await regOwner(h))!.toString()).toBe(alice.address.toString());
        const d = await itemData(s.itemAddr(h));
        expect(d.owner!.toString()).toBe(alice.address.toString());
        expect(d.isReserved).toBe(true);

        const t = await alice.send({ to: s.itemAddr(h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address }) });
        expect(exitOf(t, s.itemAddr(h)), 'the auction winner cannot resell').toBe(403);
    });

    it('a reserved item also keeps the collection admin a standing right to re-take it', async () => {
        // R7-5 noted this: isReserved doubles as an unconditional reassignment
        // licence. On a foundation-held item that is fine. On a SOLD one it is
        // a live seizure primitive that the registrar never sees.
        await wireStep1Complete();
        const name = '\u{1F947}', h = regNameHash(name), content = uriSuffixCell(name);
        await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash: h, owner: foundation.address, expiresAt: 0,
                             isReserved: true, emojiCount: 1, syncNonce: 1,
                             individualContent: snakeCell('reserved') }) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.5'), body: adminMintBody({
            nameHash: h, emojiCount: 1, numYears: 1, owner: alice.address, name, content,
            signature: signAttestationV2(h, 1, content, s.signer.secretKey, 4102444800, s.registrar, s.admin.address) }) });
        expect((await itemData(s.itemAddr(h))).owner!.toString()).toBe(alice.address.toString());

        // mid-term, well inside grace: a non-authoritative admin Mint would be
        // refused 411 on any normal item. isReserved waves it through.
        const seize = await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash: h, owner: mallory.address, expiresAt: s.bc.now! + YEAR,
                             isReserved: true, emojiCount: 1, syncNonce: 9,
                             individualContent: content }) });
        expect(exitOf(seize, s.itemAddr(h)), 'no ERR_STILL_VALID').toBe(0);
        expect((await itemData(s.itemAddr(h))).owner!.toString()).toBe(mallory.address.toString());
        // the registry still says alice — and the front end reads the registry
        expect((await regOwner(h))!.toString()).toBe(alice.address.toString());
    });

    it('CONTROL: an item that was never reserved refuses the same re-take (411)', async () => {
        await wireStep1Complete();
        const name = '\u{1F3C6}', h = regNameHash(name), content = uriSuffixCell(name);
        await s.admin.send({ to: s.registrar, value: GRAM('0.5'), body: adminMintBody({
            nameHash: h, emojiCount: 1, numYears: 1, owner: alice.address, name, content,
            signature: signAttestationV2(h, 1, content, s.signer.secretKey, 4102444800, s.registrar, s.admin.address) }) });
        const seize = await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash: h, owner: mallory.address, expiresAt: s.bc.now! + YEAR,
                             isReserved: true, emojiCount: 1, syncNonce: 9,
                             individualContent: content }) });
        expect(exitOf(seize, s.itemAddr(h)), 'ERR_STILL_VALID').toBe(411);
        expect((await itemData(s.itemAddr(h))).owner!.toString()).toBe(alice.address.toString());
        // and it transfers normally
        const t = await alice.send({ to: s.itemAddr(h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address }) });
        expect(exitOf(t, s.itemAddr(h))).toBe(0);
    });
});

// ===========================================================================
// OPS-2  STEP 1 — the wiring list is incomplete
// ===========================================================================
describe('OPS-2  step 1 never points the collection at the resolver', () => {

    it('a stack wired exactly as step 1 prescribes delegates the whole zone to the admin WALLET', async () => {
        await wireStep1();      // setMinter, setResolverRegistrar, AddResolver, SetNftCollection

        const cr = await collectionResolver();
        expect(cr.resolver.toString(), 'the R8-1 pointer was never set')
            .toBe(s.admin.address.toString());
        expect(cr.resolver.toString()).not.toBe(s.resolver.toString());

        // register a name and give it a wallet record the honest way
        const { nameHash, exit } = await buy(alice, '\u{1F680}\u{1F319}', 2);
        expect(exit).toBe(0);

        // the one address every TON integration takes for a zone
        const q = Buffer.concat([Buffer.from([0]), Buffer.from('\u{1F680}\u{1F319}', 'utf8'), Buffer.from([0])]);
        const r = await ask(s.collection, q);
        expect(r.bits).toBe(8);
        const next = nextResolverOf(r.data);
        expect(next!.toString(), 'the zone points at a plain wallet').toBe(s.admin.address.toString());

        // a client that follows the delegation gets nothing: a wallet has no
        // dnsresolve, so the walk dies rather than returning "not found".
        const hop = await ask(next!, Buffer.concat([Buffer.from([0]),
            Buffer.from('\u{1F680}\u{1F319}', 'utf8'), Buffer.from([0])]));
        expect(hop.exit, 'the second hop is not a resolver at all').not.toBe(0);

        // the record contract itself knows the name perfectly well — the only
        // broken link is the pointer step 1 forgot.
        const direct = await ask(s.resolver,
            Buffer.concat([Buffer.from('\u{1F680}\u{1F319}', 'utf8'), Buffer.from([0])]));
        expect(direct.exit).toBe(0);
        expect(direct.bits).toBeGreaterThan(0);
        expect(nameHash).toBeGreaterThan(0n);
    });

    it('step 2 then locks the omission in for 48 hours', async () => {
        await wireStep1();
        await lockStep2();      // "verify the wiring, then LockHandover"

        const fix = await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: setResolverBody(s.resolver) });
        expect(exitOf(fix, s.collection)).toBe(0);
        // staged, not applied
        expect((await collectionResolver()).resolver.toString()).toBe(s.admin.address.toString());

        const early = await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: applyResolverBody() });
        expect(exitOf(early, s.collection), 'ERR_TIMELOCK_ACTIVE').toBe(411);

        s.bc.now! += HANDOVER_TIMELOCK;
        await mallory.send({ to: s.collection, value: GRAM('0.2'), body: applyResolverBody() });
        expect((await collectionResolver()).resolver.toString()).toBe(s.resolver.toString());
    });

    it("step 2's own instruction cannot see it: handover() has no DNS slot", async () => {
        await wireStep1();
        await lockStep2();
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(mallory.address) });

        // "confirm with handover() on each: the seventh return value must read true"
        const r = await s.bc.runGetMethod(s.collection, 'handover', []);
        const sr = r.stackReader;
        sr.readAddress(); sr.readAddressOpt(); sr.readNumber();      // admin slots
        sr.readAddress(); sr.readAddressOpt(); sr.readNumber();      // minter slots
        expect(sr.readBoolean(), 'seventh value').toBe(true);
        expect(r.stack.length, 'a staged zone redirect is not in this view').toBe(7);

        // it IS visible, but only in a getter LAUNCH_READINESS never names
        const dns = await collectionResolver();
        expect(dns.pending!.toString()).toBe(mallory.address.toString());
    });
});

// ===========================================================================
// OPS-3  steps that do not exist / fail as written
// ===========================================================================
describe('OPS-3  prescribed steps checked against the artifact', () => {
    it('step 9 LockMaxEmojiCount() is not an op, and the registrar reports exit 0 anyway', async () => {
        await wireStep1Complete();
        const before = await s.bc.runGetMethod(s.registrar, 'maxEmojiCount', []);
        for (const op of [0x00000050, 0x00000051, 0x0000004f + 1]) {
            const r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
                body: beginCell().storeUint(op, 32).storeUint(0, 64).endCell() });
            expect(exitOf(r, s.registrar), `op 0x${op.toString(16)}`).toBe(0);
        }
        const after = await s.bc.runGetMethod(s.registrar, 'maxEmojiCount', []);
        expect(after.stackReader.readNumber()).toBe(before.stackReader.readNumber());
    });

    it('steps 3, 5 and 6 execute as written', async () => {
        await wireStep1Complete();
        const p = 0x1234567890abcdefn;
        const r3 = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setNormalizationPolicyBody(p) });
        expect(exitOf(r3, s.registrar), 'step 3').toBe(0);
        const r6 = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setFirstYearPriceBody(2, toNano('10')) });
        expect(exitOf(r6, s.registrar), 'step 6').toBe(0);
        const r5 = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: lockNormalizationPolicyBody() });
        expect(exitOf(r5, s.registrar), 'step 5').toBe(0);
    });

    it('an ordinary user op sent with a mistyped opcode is absorbed, not refunded', async () => {
        await wireStep1Complete();
        const { nameHash, exit } = await buy(alice, '\u{1F41E}\u{1F41B}', 2);
        expect(exit).toBe(0);
        const expiry0 = await s.bc.runGetMethod(s.registrar, 'expiryOf', [{ type: 'int', value: nameHash } as any]);
        const before = (await s.bc.getContract(s.registrar)).balance;
        // RenewName is op 0x02; a client that sends 0x03 by mistake pays in full
        const r = await bob.send({ to: s.registrar, value: GRAM('20'),
            body: beginCell().storeUint(0x00000003, 32).storeUint(0, 64)
                .storeUint(nameHash, 256).storeUint(1, 16).endCell() });
        expect(exitOf(r, s.registrar), 'reads as success').toBe(0);
        const after = (await s.bc.getContract(s.registrar)).balance;
        expect(after - before, 'the 20 GRAM stays').toBeGreaterThan(GRAM('19'));
        const expiry1 = await s.bc.runGetMethod(s.registrar, 'expiryOf', [{ type: 'int', value: nameHash } as any]);
        expect(expiry1.stackReader.readNumber(), 'and the name was not renewed')
            .toBe(expiry0.stackReader.readNumber());
    });
});

// ===========================================================================
// GROUND THAT HELD — the bootstrap window is closed to strangers
// ===========================================================================
describe('bootstrap window: only the deployer can wire', () => {
    it('no stranger can send any wiring op on any of the three contracts', async () => {
        const cases: [string, Address, Cell, number][] = [
            ['collection ChangeAdmin', s.collection, changeAdminBody(mallory.address), 401],
            ['collection SetMinter', s.collection, setMinterBody(mallory.address), 401],
            ['collection SetResolver', s.collection, setResolverBody(mallory.address), 401],
            ['collection LockHandover', s.collection, lockHandoverBody(), 401],
            ['resolver ChangeAdmin', s.resolver, resolverChangeAdminBody(mallory.address), 401],
            ['resolver SetRegistrar', s.resolver, setResolverRegistrarBody(mallory.address), 401],
            ['resolver LockHandover', s.resolver, resolverLockHandoverBody(), 401],
            ['registrar SetNftCollection', s.registrar, setNftCollectionBody(mallory.address), 401],
            ['registrar AddResolver', s.registrar, addResolverBody(mallory.address), 401],
        ];
        for (const [label, to, body, want] of cases) {
            const r = await mallory.send({ to, value: GRAM('0.2'), body });
            expect(exitOf(r, to), label).toBe(want);
        }
    });

    it('the permissionless Apply* ops cannot manufacture a pending change', async () => {
        for (const [label, to, body] of [
            ['collection ApplyMinter', s.collection, applyMinterBody()],
            ['collection ApplyResolver', s.collection, applyResolverBody()],
            ['resolver ApplyRegistrar', s.resolver, applyRegistrarBody()],
        ] as [string, Address, Cell][]) {
            const r = await mallory.send({ to, value: GRAM('0.2'), body });
            expect(exitOf(r, to), `${label} ERR_NOTHING_PENDING`).toBe(412);
        }
        // and AcceptAdmin from a stranger with nothing staged
        const a = await mallory.send({ to: s.collection, value: GRAM('0.2'), body: acceptAdminBody() });
        expect(exitOf(a, s.collection)).toBe(412);
    });

    it('a stranger can pre-deploy an item at its deterministic address and change nothing', async () => {
        await wireStep1Complete();
        const name = '\u{1F984}\u{1F308}', h = regNameHash(name);
        const at = s.itemAddr(h);
        expect(await isDeployed(at)).toBe(false);

        // the state-init is public; a bare-body deploy is accepted (top-up path)
        await mallory.send({ to: at, value: GRAM('0.3'), body: beginCell().endCell(),
            init: { code: (await import('../_fixture')).ITEM_CODE(),
                    data: (await import('../../wrappers/EmojiNft')).itemInitStateCell(h, s.collection) } } as any);

        const { exit } = await buy(alice, name, 2);
        expect(exit, 'the real mint still works').toBe(0);
        const d = await itemData(at);
        expect(d.owner!.toString()).toBe(alice.address.toString());
        expect(d.isReserved).toBe(false);
    });
});

// ===========================================================================
// GROUND THAT HELD — issuance inside the wiring window
// ===========================================================================
describe('bootstrap window: names issued before the wiring lands', () => {
    it('a name registered before SetNftCollection gets no NFT, and the collection can still be attached (V7-18b)', async () => {
        // AddResolver only — the collection is deployed but not wired
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(s.resolver) });

        const { nameHash, exit } = await buy(alice, '\u{1F31E}\u{1F31D}', 2);
        expect(exit, 'the sale completes').toBe(0);
        expect((await regOwner(nameHash))!.toString()).toBe(alice.address.toString());
        expect(await isDeployed(s.itemAddr(nameHash)), 'no NFT exists').toBe(false);

        // V7-18b keeps the first wiring open even with names on the books
        const w = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        expect(exitOf(w, s.registrar)).toBe(0);
        // ...but nothing backfills the mint
        await bob.send({ to: s.registrar, value: GRAM('20'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        expect(await isDeployed(s.itemAddr(nameHash)), 'renewal does not mint').toBe(false);

        // the operator CAN repair it, with an op no doc mentions: a collection
        // admin Mint, then the permissionless ResyncOwner to reconcile.
        const fix = await s.admin.send({ to: s.collection, value: GRAM('0.3'),
            body: mintBody({ nameHash, owner: alice.address, expiresAt: s.bc.now! + 2 * YEAR,
                             isReserved: false, emojiCount: 2, syncNonce: 1,
                             individualContent: uriSuffixCell('\u{1F31E}\u{1F31D}') }) });
        expect(exitOf(fix, s.collection)).toBe(0);
        expect(await isDeployed(s.itemAddr(nameHash))).toBe(true);
        const t = await alice.send({ to: s.itemAddr(nameHash), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address }) });
        expect(exitOf(t, s.itemAddr(nameHash)), 'and it trades').toBe(0);
        expect((await regOwner(nameHash))!.toString(), 'the registry followed')
            .toBe(bob.address.toString());
    });

    it('a name registered before the resolver knows the registrar IS healable, permissionlessly', async () => {
        // AddResolver lands first, SetRegistrar has not: the fan-out is refused
        // 402 under IGNORE_ERRORS, so the registration looks perfect and the
        // name does not resolve.
        const s2 = await deployStack();
        const a2 = await s2.bc.treasury('alice');
        const h2 = await s2.bc.treasury('healer');
        await s2.admin.send({ to: s2.resolver, value: GRAM('0.2'),
            body: setResolverRegistrarBody(h2.address) });   // wrong/placeholder
        await s2.admin.send({ to: s2.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s2.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s2.admin.send({ to: s2.collection, value: GRAM('0.2'), body: announceMinterBody() });
        await s2.admin.send({ to: s2.registrar, value: GRAM('0.2'), body: addResolverBody(s2.resolver) });

        const name = '\u{1F30D}\u{1F511}', h = regNameHash(name), content = uriSuffixCell(name);
        const salt = 0x9n;
        await a2.send({ to: s2.registrar, value: GRAM('0.2'),
            body: commitBody(commitmentHash(h, salt, a2.address)) });
        s2.bc.now! += 120;
        const rev = await a2.send({ to: s2.registrar, value: GRAM('400'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1,
                newOwner: a2.address, name, content,
                signature: signAttestationV2(h, 2, content, s2.signer.secretKey, 4102444800, s2.registrar, a2.address) }) });
        expect(exitOf(rev, s2.registrar)).toBe(0);
        let no = await s2.bc.runGetMethod(s2.resolver, 'name_owner', [{ type: 'int', value: h } as any]);
        expect(no.stackReader.readAddressOpt(), 'the resolver never learned it').toBeNull();

        // finish the wiring, then heal with the permissionless op
        await s2.admin.send({ to: s2.resolver, value: GRAM('0.2'),
            body: setResolverRegistrarBody(s2.registrar) });
        await h2.send({ to: s2.itemAddr(h), value: GRAM('0.5'), body: resyncOwnerBody() });
        no = await s2.bc.runGetMethod(s2.resolver, 'name_owner', [{ type: 'int', value: h } as any]);
        expect(no.stackReader.readAddressOpt()!.toString(), 'ResyncOwner repairs it')
            .toBe(a2.address.toString());
    });

    it('a name registered while the collection minter is still the deployer gets no NFT, silently', async () => {
        await wireStep1Complete();
        // simulate "minter not yet repointed": bootstrap SetMinter applies instantly
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(mallory.address) });

        const { nameHash, res, exit } = await buy(alice, '\u{1F41D}\u{1F36F}', 2);
        expect(exit, 'the registrar reports success').toBe(0);
        expect(exitOf(res, s.collection), 'while the collection refuses the mint').toBe(402);
        expect(await isDeployed(s.itemAddr(nameHash))).toBe(false);
        // NoBounce: the registrar never learns
        expect((await regOwner(nameHash))!.toString()).toBe(alice.address.toString());
    });
});
