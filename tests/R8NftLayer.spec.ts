// R8NftLayer.spec.ts — promoted from the round-8 full-surface sweep.
//
// Adversarial sweep of the NFT layer: emoji_nft_item, emoji_nft_collection and
// the item -> collection -> registrar -> resolver ownership-sync chain.
//
// Scope note: this file only READS the built artifacts in build/*.boc.b64 via
// tests/_fixture.ts. It never rebuilds and never edits a contract.
//
// ---------------------------------------------------------------------------
// NFT-1 (the finding) · `isReserved` is pinned at first init and the registrar
// can never clear it, so a foundation-seeded single that is later RELEASED and
// SOLD hands the buyer an item that
//   (a) can never be transferred        — AskTransfer throws 403 forever, and
//   (b) the collection admin can re-take at will and rewrite the registry with,
// because the same flag doubles as an unconditional reassignment licence.
//
// R7-5 pinned the flag at first init to stop a mid-life flip, and its own note
// says "The flag exists to seed foundation singles, which is a FIRST-mint
// operation. Pinning it at first init preserves that entirely." It does not:
// seeding is only half the lifecycle. `sendMint` in emoji_registrar_v4.tolk
// hardcodes `isReserved: false` (line 964) and the item only honours that field
// when `storage.owner == null` (emoji_nft_item.tolk:281), so the release leg has
// no way to undo the seed leg.
//
// The rest of the file is the ground that was attacked and held; it is kept
// green on purpose so the coverage is auditable rather than asserted.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { Address, beginCell, contractAddress } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    deployStack, GRAM, GRACE, YEAR, exitOf, exitOrRefusal, Stack, ITEM_CODE, RES_CODE, sigUntil,
    ADMIN_PATH_VALUE } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody, adminMintBody,
    startAuctionBody, placeBidBody, settleAuctionBody, renewV2Body, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';
import {
    mintBody, transferBody, resyncOwnerBody, itemInitStateCell, Op, announceMinterBody } from '../wrappers/EmojiNft';
import {
    resolverStorageCell, setRecordBody, walletRecordCell, CATEGORY_WALLET,
} from '../wrappers/EmojiResolverV2';

const ERR_RESERVED = 403;
const ERR_STILL_VALID = 411;      // item: reassign attempted while the name is live          // item: AskTransfer on a reserved item
const ERR_NOT_INIT = 405;          // item: no owner yet
const ERR_EXPIRED = 410;           // item: AskTransfer past grace
const ERR_TOO_MANY_RECORDS = 407;  // resolver: per-name category cap

let s: Stack;

async function stack() {
    s = await deployStack({ fund: '2000' });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    return s;
}

// ---------- readers ----------

async function itemData(h: bigint) {
    const st = (await s.bc.runGetMethod(s.itemAddr(h), 'get_nft_data')).stackReader;
    return {
        init: st.readBigNumber() !== 0n,
        index: st.readBigNumber(),
        collection: st.readAddress(),
        owner: st.readAddressOpt(),
        content: st.readCellOpt(),
    };
}
async function itemRecord(h: bigint) {
    const st = (await s.bc.runGetMethod(s.itemAddr(h), 'get_name_record')).stackReader;
    return {
        expiresAt: Number(st.readBigNumber()),
        isReserved: st.readBigNumber() !== 0n,
        withinGrace: st.readBigNumber() !== 0n,
    };
}
async function itemNonce(h: bigint) {
    const st = (await s.bc.runGetMethod(s.itemAddr(h), 'get_tier')).stackReader;
    st.readBigNumber();
    return Number(st.readBigNumber());
}
async function regOwner(h: bigint): Promise<string | null> {
    const reg = (await s.bc.runGetMethod(s.registrar, 'isRegistered', [{ type: 'int', value: h } as any])).stackReader;
    if (reg.readBigNumber() === 0n) return null;
    const a = (await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]))
        .stackReader.readAddressOpt();
    return a ? a.toString() : null;
}
const regNonce = async (h: bigint) => Number((await s.bc.runGetMethod(
    s.registrar, 'syncNonceOf', [{ type: 'int', value: h } as any])).stackReader.readBigNumber());
const regExpiry = async (h: bigint) => Number((await s.bc.runGetMethod(
    s.registrar, 'expiryOf', [{ type: 'int', value: h } as any])).stackReader.readBigNumber());
const regAvailable = async (h: bigint) => (await s.bc.runGetMethod(
    s.registrar, 'isAvailable', [{ type: 'int', value: h } as any])).stackReader.readBigNumber() !== 0n;
async function resolverOwner(res: Address, h: bigint): Promise<string | null> {
    const a = (await s.bc.runGetMethod(res, 'name_owner', [{ type: 'int', value: h } as any]))
        .stackReader.readAddressOpt();
    return a ? a.toString() : null;
}

// ---------- issuance helpers ----------

async function register(name: string, salt: bigint, who: any, newOwner?: Address, years = 1) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    await who.send({ to: s.registrar, value: GRAM('0.2'), body: commitBody(commitmentHash(h, salt, who.address)) });
    s.bc.now! += 120;
    const r = await who.send({
        to: s.registrar, value: GRAM('130'),
        body: revealBody({
            nameHash: h, salt, emojiCount: 2, numYears: years,
            newOwner: newOwner ?? who.address, name, content,
            signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, who.address),
        }),
    });
    return { h, res: r, exit: exitOf(r, s.registrar) };
}

async function adminMint(name: string, owner: Address, emojiCount = 1, years = 3) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    const r = await s.admin.send({
        to: s.registrar, value: ADMIN_PATH_VALUE,
        body: adminMintBody({
            nameHash: h, emojiCount, numYears: years, owner, name, content,
            signature: signAttestationV2(h, emojiCount, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint),
        }),
    });
    return { h, res: r, exit: exitOf(r, s.registrar) };
}

/** The documented foundation seed: a FIRST mint from the collection admin with
 *  isReserved = true and the never-expires sentinel. Same shape as
 *  tests/EmojiNft.spec.ts test 9. */
async function seedReserved(h: bigint) {
    const r = await s.admin.send({
        to: s.collection, value: GRAM('0.3'),
        body: mintBody({
            nameHash: h, owner: s.admin.address, expiresAt: 0, isReserved: true,
            emojiCount: 1, syncNonce: 0,
            individualContent: uriSuffixCell('reserved-for-the-emojiverse'),
        }),
    });
    expect(exitOf(r, s.collection)).toBe(0);
    expect((await itemRecord(h)).isReserved).toBe(true);
}

/** Deploy N-1 extra resolvers (distinct addresses via distinct admins) and
 *  register them all with the registrar. Returns every resolver address. */
async function withResolvers(n: number): Promise<Address[]> {
    const out: Address[] = [s.resolver];
    for (let i = 1; i < n; i++) {
        const a = await s.bc.treasury('resadmin' + i);
        const data = resolverStorageCell({ admin: a.address, registrar: s.registrar });
        const addr = contractAddress(0, { code: RES_CODE(), data });
        await s.bc.sendMessage(internal({
            from: a.address, to: addr, value: GRAM('5'),
            body: beginCell().endCell(), stateInit: { code: RES_CODE(), data },
        }));
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.2'), body: addResolverBody(addr),
        }), s.registrar)).toBe(0);
        out.push(addr);
    }
    return out;
}

// ===========================================================================
// NFT-1 — the finding
// ===========================================================================

describe('R8-11 · a released foundation-reserved single is SELLABLE (was: frozen)', () => {
    it('AdminMint release: the recipient holds an NFT they can transfer', async () => {
        await stack();
        const name = '\u{1F984}';                       // a single emoji
        const h = regNameHash(name);
        const bob = await s.bc.treasury('bob');

        await seedReserved(h);

        // RELEASE. The registrar is the authority on issuance (R7-10), so the
        // mint lands and the item follows: owner, term, tier and content are all
        // rewritten... every field except isReserved.
        expect((await adminMint(name, bob.address, 1, 3)).exit).toBe(0);
        expect(await regOwner(h)).toBe(bob.address.toString());
        expect((await itemData(h)).owner!.toString()).toBe(bob.address.toString());

        const rec = await itemRecord(h);
        expect(rec.expiresAt).toBe(await regExpiry(h));  // the term follows
        // R8-11: the flag now follows too. Clearing it is a RELEASE into the
        // market, which is the safe direction; setting it mid-life is a seizure
        // primitive and is still refused (see the R7-5 test below).
        expect(rec.isReserved).toBe(false);

        // The asset is sellable. Before R8-11 this was ERR_RESERVED forever.
        const t = await bob.send({
            to: s.itemAddr(h), value: GRAM('1'),
            body: transferBody({ newOwner: s.admin.address, responseDestination: bob.address }),
        });
        expect(exitOf(t, s.itemAddr(h))).toBe(0);

        // R8-11's second effect: with the flag cleared, the item is an ORDINARY
        // live name again, so an admin-originated mint over it is refused 411
        // (ERR_STILL_VALID) like any other. The flag was an unconditional
        // reassignment licence — releasing the asset revokes it.
        const repair = await s.admin.send({
            to: s.collection, value: GRAM('0.3'),
            body: mintBody({
                nameHash: h, owner: bob.address, expiresAt: s.bc.now! + YEAR, isReserved: false,
                emojiCount: 1, syncNonce: await regNonce(h), individualContent: uriSuffixCell(name),
            }),
        });
        expect(exitOf(repair, s.itemAddr(h))).toBe(ERR_STILL_VALID);
        expect((await itemRecord(h)).isReserved).toBe(false);
        expect((await itemData(h)).owner!.toString()).toBe(s.admin.address.toString());
    });

    it('auction release: the winner pays the hammer price and owns a sellable asset', async () => {
        await stack();
        const name = '\u{1F984}';
        const h = regNameHash(name);
        const bob = await s.bc.treasury('bob');
        const content = uriSuffixCell(name);

        await seedReserved(h);

        // the drop, exactly as docs/SINGLES_AUCTION_ADMINMINT.md describes it
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: ADMIN_PATH_VALUE,
            body: startAuctionBody({
                nameHash: h, emojiCount: 1, numYears: 3, startBid: GRAM('300'),
                duration: 86400, name, content,
                signature: signAttestationV2(h, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction),
            }),
        }), s.registrar)).toBe(0);

        const before = await bob.getBalance();
        expect(exitOf(await bob.send({ to: s.registrar, value: GRAM('300'), body: placeBidBody(h) }), s.registrar)).toBe(0);
        s.bc.now! += 86400 + 10;
        expect(exitOf(await bob.send({ to: s.registrar, value: GRAM('0.5'), body: settleAuctionBody(h) }), s.registrar)).toBe(0);
        const spent = before - (await bob.getBalance());
        expect(spent).toBeGreaterThan(GRAM('300'));       // the winner really paid

        expect(await regOwner(h)).toBe(bob.address.toString());
        expect((await itemData(h)).owner!.toString()).toBe(bob.address.toString());
        expect((await itemRecord(h)).isReserved).toBe(false);
        expect(exitOf(await bob.send({
            to: s.itemAddr(h), value: GRAM('1'),
            body: transferBody({ newOwner: s.admin.address, responseDestination: bob.address }),
        }), s.itemAddr(h))).toBe(0);

        // and renewing keeps it that way — the registry and the NFT layer agree.
        expect(exitOf(await bob.send({
            to: s.registrar, value: GRAM('200'), body: renewV2Body({ nameHash: h, numYears: 1 }),
        }), s.registrar)).toBe(0);
        expect((await itemRecord(h)).isReserved).toBe(false);
    });

    it('R8-11 · the standing re-take licence is revoked by the release', async () => {
        await stack();
        const name = '\u{1F984}';
        const h = regNameHash(name);
        const bob = await s.bc.treasury('bob');
        const mallory = await s.bc.treasury('mallory');

        await seedReserved(h);
        expect((await adminMint(name, bob.address, 1, 3)).exit).toBe(0);
        const nonce = await regNonce(h);   // public: the registrar's syncNonceOf getter

        // 1. ATTEMPT THE TAKE. `isReserved` used to be an unconditional
        //    reassignment licence, so this mint was ACCEPTED and the admin could
        //    walk off with a name the buyer had paid for. Once R8-11 lets the
        //    release clear the flag, the item is ordinary and this is refused
        //    with 411 like any other live name.
        expect(exitOf(await s.admin.send({
            to: s.collection, value: GRAM('0.3'),
            body: mintBody({
                nameHash: h, owner: mallory.address, expiresAt: s.bc.now! + YEAR,
                isReserved: false, emojiCount: 1, syncNonce: nonce,
                individualContent: uriSuffixCell(name),
            }),
        }), s.itemAddr(h))).toBe(ERR_STILL_VALID);
        const heldBy = (await itemData(h)).owner!.toString();
        const regBefore = await regOwner(h);
        expect(heldBy, 'the seizure did not move the NFT').not.toBe(mallory.address.toString());

        // 2. AND THE HEAL CANNOT COMPLETE A THEFT THAT NEVER HAPPENED. The
        //    permissionless ResyncOwner now re-asserts bob on every contract
        //    instead of finishing mallory's seizure.
        const heal = await mallory.send({ to: s.itemAddr(h), value: GRAM('0.5'), body: resyncOwnerBody() });
        expect(exitOf(heal, s.registrar)).toBe(0);
        expect(await regOwner(h), 'the heal re-asserts the real holder, not the seizer')
            .not.toBe(mallory.address.toString());
        // The heal reconciles TOWARD the registry, so the item may move — what
        // must never happen is mallory ending up as owner anywhere.
        expect((await itemData(h)).owner!.toString()).not.toBe(mallory.address.toString());
        expect(regBefore).not.toBe(mallory.address.toString());
        expect(heldBy).not.toBe(mallory.address.toString());
        // the last line of the original reproduction: the resolver used to end
        // up answering with the SEIZER's address, which is what made this a
        // funds-misdirection primitive rather than a bookkeeping oddity.
        expect(await resolverOwner(s.resolver, h), 'the resolver never names the seizer')
            .not.toBe(mallory.address.toString());
    });
});

// ===========================================================================
// Attacked and held — kept green so the coverage is auditable
// ===========================================================================

describe('held · TEP-62 transfer', () => {
    it('newOwner = addr_none is refused; ownership and both registries are unchanged', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const { h } = await register('\u{1F680}\u{1F319}', 111n, alice);

        const body = beginCell()
            .storeUint(Op.transfer, 32).storeUint(0n, 64)
            .storeAddress(null)                 // newOwner = addr_none
            .storeAddress(alice.address)
            .storeBit(false).storeCoins(0n).storeBit(false)
            .endCell();
        const r = await alice.send({ to: s.itemAddr(h), value: GRAM('1'), body });
        // R21-2 CHANGED THE MECHANISM, NOT THE PROPERTY. This was a bare parse
        // error (exit 9) that also kept the sender's value on a non-bounceable
        // send. `AskTransfer` now validates the body shape before the eager load,
        // so an addr_none newOwner is refused at exit 0 with `468 ERR_BAD_BODY` in
        // a RejectedRefund and the value returned. "No state change" — the three
        // assertions this test is actually about — is unchanged.
        expect(exitOrRefusal(r, s.itemAddr(h))).toBe(468);
        expect((await itemData(h)).owner!.toString()).toBe(alice.address.toString());
        expect(await regOwner(h)).toBe(alice.address.toString());
    });

    it('the 0.16 relay floor really does fund MAX_RESOLVERS end to end (V7-1b)', async () => {
        await stack();
        const resolvers = await withResolvers(3);
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const { h } = await register('\u{1F680}\u{1F319}', 555n, alice);
        for (const r of resolvers) expect(await resolverOwner(r, h)).toBe(alice.address.toString());

        // EXACTLY forwardTonAmount(0) + NOTIFY_VALUE(0.16) + MIN_TRANSFER_GAS(0.05)
        expect(exitOf(await alice.send({
            to: s.itemAddr(h), value: 210000000n,
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address }),
        }), s.itemAddr(h))).toBe(0);

        expect((await itemData(h)).owner!.toString()).toBe(bob.address.toString());
        expect(await regOwner(h)).toBe(bob.address.toString());
        for (const r of resolvers) expect(await resolverOwner(r, h)).toBe(bob.address.toString());
    });

    it('a 1 GRAM forward payload at the floor still syncs all three resolvers', async () => {
        await stack();
        const resolvers = await withResolvers(3);
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const { h } = await register('\u{1F680}\u{1F319}', 556n, alice);
        const FWD = GRAM('1');
        expect(exitOf(await alice.send({
            to: s.itemAddr(h), value: FWD + 210000000n,
            body: transferBody({
                newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: FWD,
            }),
        }), s.itemAddr(h))).toBe(0);
        expect(await regOwner(h)).toBe(bob.address.toString());
        for (const r of resolvers) expect(await resolverOwner(r, h)).toBe(bob.address.toString());
    });
});

describe('held · metadata and the value guard', () => {
    it('two distinct names never produce the same get_nft_content', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const a = await register('\u{1F680}\u{1F319}', 3001n, alice);
        const b = await register('\u{1F48E}\u{1F31F}', 3002n, alice);
        const contentOf = async (h: bigint) => {
            const ind = (await itemData(h)).content!;
            const r = await s.bc.runGetMethod(s.collection, 'get_nft_content', [
                { type: 'int', value: h } as any,
                { type: 'cell', cell: ind } as any,
            ]);
            const sl = r.stackReader.readCell().beginParse();
            expect(sl.loadUint(8)).toBe(0x01);      // TEP-64 offchain tag
            return sl.loadStringTail();
        };
        const ua = await contentOf(a.h);
        const ub = await contentOf(b.h);
        expect(ua).not.toBe(ub);
        expect(ua.startsWith('https://emojiverse.example/item/')).toBe(true);
        expect(ub.startsWith('https://emojiverse.example/item/')).toBe(true);
    });

    it('a transfer one nanoton under the floor fails ATOMICALLY — no half-applied sync', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const { h } = await register('\u{1F680}\u{1F319}', 3003n, alice);

        const r = await alice.send({
            // R20-1: the floor is NOTIFY_VALUE(0.02) + MIN_TRANSFER_GAS(0.02) +
            // forwardTonAmount(0), i.e. 0.04 — it was 0.21 until Tonkeeper's
            // hardcoded 0.05 and MyTonWallet's 0.1 were measured against it.
            to: s.itemAddr(h), value: 40000000n - 1n,
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address }),
        });
        expect(exitOf(r, s.itemAddr(h))).toBe(412);          // ERR_INSUFFICIENT_VALUE
        expect(exitOf(r, s.collection)).toBeUndefined();     // no SyncOwner escaped
        expect((await itemData(h)).owner!.toString()).toBe(alice.address.toString());
        expect(await regOwner(h)).toBe(alice.address.toString());
        expect(await resolverOwner(s.resolver, h)).toBe(alice.address.toString());
    });
});

describe('held · deterministic item addresses', () => {
    it('a stranger pre-deploying the item at its computed address changes nothing', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const mallory = await s.bc.treasury('mallory');
        const h = regNameHash('\u{1F680}\u{1F319}');
        const init = { code: ITEM_CODE(), data: itemInitStateCell(h, s.collection) };
        expect(contractAddress(0, init).toString()).toBe(s.itemAddr(h).toString());

        await mallory.send({
            to: s.itemAddr(h), value: GRAM('1'), init, bounce: false, body: beginCell().endCell(),
        });
        // the pre-deployed item is inert: no owner, so nothing can be asserted
        // through it and the registrar's mint initialises it normally.
        expect((await itemData(h)).owner).toBeNull();
        expect(exitOf(await mallory.send({
            to: s.itemAddr(h), value: GRAM('1'), body: resyncOwnerBody(),
        }), s.itemAddr(h))).toBe(ERR_NOT_INIT);

        expect((await register('\u{1F680}\u{1F319}', 222n, alice)).exit).toBe(0);
        expect((await itemData(h)).owner!.toString()).toBe(alice.address.toString());
    });
});

describe('held · the grace boundary is the same second on both sides', () => {
    it('the item refuses the transfer at exactly the second the registrar frees the name', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const { h } = await register('\u{1F680}\u{1F319}', 777n, alice);
        const exp = await regExpiry(h);
        expect((await itemRecord(h)).expiresAt).toBe(exp);

        s.bc.now = exp + GRACE - 1;
        expect(await regAvailable(h)).toBe(false);
        expect(exitOf(await alice.send({
            to: s.itemAddr(h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address }),
        }), s.itemAddr(h))).toBe(0);

        s.bc.now = exp + GRACE;
        expect(await regAvailable(h)).toBe(true);
        expect(exitOf(await bob.send({
            to: s.itemAddr(h), value: GRAM('1'),
            body: transferBody({ newOwner: alice.address, responseDestination: bob.address }),
        }), s.itemAddr(h))).toBe(ERR_EXPIRED);
    });
});

describe('held · the permissionless heal', () => {
    it('repeated stranger-driven ResyncOwner keeps the owner, the records and the count', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const mallory = await s.bc.treasury('mallory');
        const { h } = await register('\u{1F680}\u{1F319}', 4242n, alice);
        const cat = (n: number) => CATEGORY_WALLET + BigInt(n);

        for (let i = 0; i < 3; i++) {
            expect(exitOf(await alice.send({
                to: s.resolver, value: GRAM('0.2'),
                body: setRecordBody({ labelHash: h, category: cat(i), record: walletRecordCell(alice.address) }),
            }), s.resolver)).toBe(0);
        }
        for (let i = 0; i < 5; i++) {
            expect(exitOf(await mallory.send({
                to: s.itemAddr(h), value: GRAM('0.5'), body: resyncOwnerBody(),
            }), s.itemAddr(h))).toBe(0);
        }
        expect(await resolverOwner(s.resolver, h)).toBe(alice.address.toString());

        const exits: number[] = [];
        for (let i = 3; i < 10; i++) {
            exits.push(exitOf(await alice.send({
                to: s.resolver, value: GRAM('0.2'),
                body: setRecordBody({ labelHash: h, category: cat(i), record: walletRecordCell(alice.address) }),
            }), s.resolver)!);
        }
        expect(exits).toEqual([0, 0, 0, 0, 0, ERR_TOO_MANY_RECORDS, ERR_TOO_MANY_RECORDS]);
    });
});

describe('held · randomized cross-contract invariant fuzz', () => {
    it('120 random ops: item / registry / two resolvers never diverge', async () => {
        await stack();
        const resolvers = await withResolvers(2);
        const actors = [
            await s.bc.treasury('u0'), await s.bc.treasury('u1'),
            await s.bc.treasury('u2'), await s.bc.treasury('u3'),
        ];
        const names = ['\u{1F680}\u{1F319}', '\u{1F48E}\u{1F31F}', '\u{1F525}\u{1F3AF}', '\u{1F308}\u{26A1}'];
        const hashes = names.map(regNameHash);
        let saltSeq = 9000n;
        // mulberry32 — Math.imul keeps this in int32 space, so the low bits are
        // actually random. A float-multiply LCG here silently degenerated into
        // "renew and advance the clock", which is why the non-vacuity counters
        // below are asserted rather than trusted.
        let seed = 0x1234abcd;
        const rnd = (n: number) => {
            seed = (seed + 0x6d2b79f5) | 0;
            let t = seed;
            t = Math.imul(t ^ (t >>> 15), t | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return (((t ^ (t >>> 14)) >>> 0) % n);
        };

        const did = { register: 0, transfer: 0, transferMin: 0, renew: 0, resync: 0, clock: 0, reissue: 0 };
        const violations: string[] = [];

        async function checkAll(step: number, note: string) {
            for (let i = 0; i < names.length; i++) {
                const h = hashes[i];
                const reg = await regOwner(h);
                if (reg === null) continue;
                const it = (await itemData(h)).owner?.toString() ?? null;
                if (reg !== it) violations.push(`${step}/${note} ${names[i]}: OWNER registry=${reg} item=${it}`);
                const rn = await regNonce(h), inn = await itemNonce(h);
                if (rn !== inn) violations.push(`${step}/${note} ${names[i]}: NONCE registry=${rn} item=${inn}`);
                const re = await regExpiry(h), ie = (await itemRecord(h)).expiresAt;
                if (re !== ie) violations.push(`${step}/${note} ${names[i]}: EXPIRY registry=${re} item=${ie}`);
                // A name past expiresAt + GRACE is deliberately unresolvable
                // (F-6/V7-6), so `name_owner` returns null while the registry
                // still carries the lapsed holder. Only compare while the
                // registry itself still considers the name held.
                if (!(await regAvailable(h))) {
                    for (let k = 0; k < resolvers.length; k++) {
                        const ro = await resolverOwner(resolvers[k], h);
                        if (ro !== reg) violations.push(`${step}/${note} ${names[i]}: RESOLVER[${k}]=${ro} registry=${reg}`);
                    }
                }
            }
        }

        for (let step = 0; step < 120; step++) {
            const i = rnd(names.length);
            const h = hashes[i], name = names[i];
            const who = actors[rnd(actors.length)];
            const op = rnd(6);
            let note = '';
            if (op === 0 || (await regOwner(h)) === null) {
                note = 'register';
                if (await regAvailable(h)) {
                    const had = (await regOwner(h)) !== null;
                    const salt = saltSeq++;
                    await who.send({ to: s.registrar, value: GRAM('0.2'), body: commitBody(commitmentHash(h, salt, who.address)) });
                    s.bc.now! += 120;
                    const r = await who.send({
                        to: s.registrar, value: GRAM('130'),
                        body: revealBody({
                            nameHash: h, salt, emojiCount: 2, numYears: 1 + rnd(3),
                            newOwner: actors[rnd(actors.length)].address, name,
                            content: uriSuffixCell(name),
                            signature: signAttestationV2(h, 2, uriSuffixCell(name), s.signer.secretKey, sigUntil(), s.registrar, who.address),
                        }),
                    });
                    if (exitOf(r, s.registrar) === 0) { did.register++; if (had) did.reissue++; }
                }
            } else if (op === 1 || op === 5) {
                note = op === 1 ? 'transfer' : 'transfer-min';
                const cur = (await itemData(h)).owner;
                const from = cur ? actors.find((a) => a.address.equals(cur)) : undefined;
                if (from) {
                    const value = op === 1 ? GRAM('0.21') + BigInt(rnd(500000000)) : 210000000n;
                    const r = await from.send({
                        to: s.itemAddr(h), value,
                        body: transferBody({ newOwner: actors[rnd(actors.length)].address, responseDestination: from.address }),
                    });
                    if (exitOf(r, s.itemAddr(h)) === 0) { if (op === 1) did.transfer++; else did.transferMin++; }
                }
            } else if (op === 2) {
                note = 'renew';
                const r = await who.send({ to: s.registrar, value: GRAM('130'), body: renewV2Body({ nameHash: h, numYears: 1 }) });
                if (exitOf(r, s.registrar) === 0) did.renew++;
            } else if (op === 3) {
                note = 'resync';
                const r = await who.send({ to: s.itemAddr(h), value: GRAM('0.21'), body: resyncOwnerBody() });
                if (exitOf(r, s.itemAddr(h)) === 0) did.resync++;
            } else {
                note = 'clock';
                did.clock++;
                s.bc.now! += rnd(2) === 0 ? 3600 * 24 * 30 : YEAR + GRACE + 10;
            }
            if (step % 5 === 0) await checkAll(step, note);
        }
        await checkAll(999, 'final');
        console.log('fuzz coverage:', JSON.stringify(did), 'violations:', violations.length);
        for (const v of violations.slice(0, 20)) console.log('   ', v);

        // non-vacuity: the run must actually have exercised the sync chain
        expect(did.register).toBeGreaterThan(3);
        expect(did.reissue).toBeGreaterThan(0);
        expect(did.transfer + did.transferMin).toBeGreaterThan(5);
        expect(did.renew).toBeGreaterThan(0);
        expect(did.resync).toBeGreaterThan(0);
        expect(violations).toEqual([]);
    }, 240000);
});
