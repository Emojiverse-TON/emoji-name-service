/**
 * R30/A1 — CAN A PRIVILEGED KEY TAKE A NAME SOMEBODY ALREADY PAID FOR?
 *
 * This is the question a GetGems buyer asks. It is answered here against the
 * shipped bytecode, one door at a time, with the controls that prove the answer
 * is a property of the code and not of the fixture.
 *
 * The doors that write an item's `owner` are exactly two:
 *   collection admin  ->  Mint            (authoritative = FALSE)
 *   registrar         ->  MintFwd         (authoritative = TRUE, via issueName)
 * and the item's own guard is
 *   emoji_nft_item.tolk:1357
 *     if (storage.owner != null && !msg.authoritative)
 *         assert (isReserved || expiresAt == 0 || !isWithinGrace()) throw 411
 *
 * So an admin Mint over a LIVE item is refused — unless the item's `expiresAt`
 * is the 0 sentinel, which is the third disjunct. This spec measures exactly
 * which populations sit on the wrong side of that `||`.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    deployStack, Stack, GRAM, YEAR, ITEM_CODE, attest, sigUntil, wireCollection,
    registerOps, exitOf, ADMIN_PATH_VALUE,
} from '../../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, nameCell, adminMintBody, commitBody, commitmentHash,
    revealBody, makePermanentBody, ATT_PURPOSE,
} from '../../../wrappers/EmojiRegistrarV4';
import { mintBody, transferBody, readNftData, readNameData } from '../../../wrappers/EmojiNft';

const log = (s = '') => console.log('  ' + s);
const eq = (a: Address | null) => a ? a.toString({ bounceable: true, urlSafe: true }).slice(0, 10) + '…' : 'null';

async function itemState(bc: Blockchain, at: Address) {
    const nd = await bc.runGetMethod(at, 'get_name_data');
    const d = readNameData(nd.stackReader as any);
    return d;
}

/** Full retail registration through commit/reveal. Returns the item address. */
async function register(s: Stack, buyer: SandboxContract<TreasuryContract>, name: string, years = 1) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    const salt = 0x1234n;
    const cm = commitmentHash(h, salt, buyer.address);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(cm) });
    s.bc.now = (s.bc.now ?? 0) + 120;
    const ops = await registerOps(s.bc, s.registrar, name);
    const price = await s.bc.runGetMethod(s.registrar, 'priceRegister',
        [{ type: 'int', value: 2n } as any, { type: 'int', value: BigInt(years) } as any]);
    const cost = price.stackReader.readBigNumber();
    const until = sigUntil(s.bc);
    const sig = attest(h, 2, content, s.signer.secretKey, until, s.registrar, buyer.address,
                       0n, ATT_PURPOSE.reveal);
    const r = await buyer.send({
        to: s.registrar, value: cost + ops + GRAM('0.2'),
        body: revealBody({ nameHash: h, salt, newOwner: buyer.address, rawName: nameCell(name),
                           emojiCount: 2, numYears: years, content, sigValidUntil: until,
                           signature: sig }),
    });
    return { h, item: s.itemAddr(h), r };
}

describe('R30/A1 — the seizure surface', () => {
    let s: Stack & { admin: SandboxContract<TreasuryContract> };
    let alice: SandboxContract<TreasuryContract>;
    let bob: SandboxContract<TreasuryContract>;
    let mallory: SandboxContract<TreasuryContract>;

    beforeAll(async () => {
        s = await deployStack({ withResolver: false });
        await wireCollection(s);
        alice = await s.bc.treasury('alice', { balance: toNano('100000') });
        bob = await s.bc.treasury('bob', { balance: toNano('100000') });
        mallory = await s.bc.treasury('mallory', { balance: toNano('100000') });
    });

    it('A1-1 CONTROL: the collection admin CANNOT re-mint a live, retail-bought name', async () => {
        const { h, item } = await register(s, alice, '\u{1F680}\u{1F319}');   // 🚀🌙
        const before = await itemState(s.bc, item);
        expect(before.owner!.equals(alice.address)).toBe(true);

        const res = await s.admin.send({
            to: s.collection, value: GRAM('1'),
            body: mintBody({ nameHash: h, owner: mallory.address,
                             expiresAt: (s.bc.now ?? 0) + YEAR, isReserved: false,
                             emojiCount: 2, individualContent: uriSuffixCell('\u{1F680}\u{1F319}') }),
        });
        const after = await itemState(s.bc, item);
        log(`item exit at the ITEM      : ${exitOf(res, item)}   (411 = ERR_STILL_VALID)`);
        log(`owner before / after       : ${eq(before.owner)} / ${eq(after.owner)}`);
        expect(exitOf(res, item)).toBe(411);
        expect(after.owner!.equals(alice.address)).toBe(true);
    });

    it('A1-2 CONTROL: a PERMANENT single, issued through the door LAUNCH_READINESS '
     + 'recommends (registrar AdminMint numYears 0), is NOT seizable', async () => {
        const NAME = '\u{1F996}';                                  // 🦖, a single
        const h = regNameHash(NAME);
        const item = s.itemAddr(h);
        const content = uriSuffixCell(NAME);
        const until = sigUntil(s.bc);
        const sig = attest(h, 1, content, s.signer.secretKey, until, s.registrar, s.admin.address,
                           0n, ATT_PURPOSE.adminMint);
        const mint = await s.admin.send({
            to: s.registrar, value: ADMIN_PATH_VALUE,
            body: adminMintBody({ nameHash: h, owner: alice.address, emojiCount: 1, numYears: 0,
                                  content, rawName: nameCell(NAME), sigValidUntil: until, signature: sig }),
        });
        let st = await itemState(s.bc, item);
        log(`AdminMint numYears 0 -> registrar exit ${exitOf(mint, s.registrar)}  `
          + `item owner=${eq(st.owner)} expiresAt=0x${st.expiresAt.toString(16)}`);
        expect(st.owner!.equals(alice.address)).toBe(true);
        expect(st.expiresAt).toBe(0xFFFFFFFF);

        // it MOVES (the R28 property), so it is a real tradable asset...
        const tr = await alice.send({ to: item, value: GRAM('0.5'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
        st = await itemState(s.bc, item);
        log(`Alice -> Bob transfer exit ${exitOf(tr, item)}  owner=${eq(st.owner)}`);
        expect(st.owner!.equals(bob.address)).toBe(true);

        // ...and the admin cannot take it back, by either door.
        for (const ex of [0xFFFFFFFF, 0, (s.bc.now ?? 0) + YEAR]) {
            const res = await s.admin.send({ to: s.collection, value: GRAM('1'),
                body: mintBody({ nameHash: h, owner: mallory.address, expiresAt: ex,
                                 isReserved: false, emojiCount: 1, individualContent: content }) });
            const at = await itemState(s.bc, item);
            log(`  admin Mint expiresAt=0x${ex.toString(16).padStart(8, '0')} -> `
              + `collection ${exitOf(res, s.collection) ?? 0} / item ${exitOf(res, item) ?? '-'}  owner=${eq(at.owner)}`);
            expect(at.owner!.equals(bob.address)).toBe(true);
        }
        s.bc.now = (s.bc.now ?? 0) + 40 * YEAR;
        const late = await s.admin.send({ to: s.collection, value: GRAM('1'),
            body: mintBody({ nameHash: h, owner: mallory.address, expiresAt: 0,
                             isReserved: false, emojiCount: 1, individualContent: content }) });
        st = await itemState(s.bc, item);
        log(`  +40 years                       -> item ${exitOf(late, item)}  owner=${eq(st.owner)}`);
        expect(st.owner!.equals(bob.address)).toBe(true);
    });

    it('A1-3 THE HOLE: an item whose expiresAt is the 0 sentinel is re-mintable FOREVER, '
     + 'including after it has been sold to a third party', async () => {
        // The documented foundation-seeding path: collection admin Mint, expiresAt 0.
        const h = regNameHash('\u{1F984}');                       // 🦄, a single
        const item = s.itemAddr(h);

        // 1. seed it, reserved
        await s.admin.send({ to: s.collection, value: GRAM('1'),
            body: mintBody({ nameHash: h, owner: s.admin.address, expiresAt: 0,
                             isReserved: true, emojiCount: 1,
                             individualContent: uriSuffixCell('\u{1F984}') }) });
        let st = await itemState(s.bc, item);
        log(`1. seeded          owner=${eq(st.owner)} expiresAt=${st.expiresAt} reserved=${st.isReserved}`);
        expect(st.isReserved).toBe(true);

        // 2. release it to Alice (the only documented release path — the same door)
        await s.admin.send({ to: s.collection, value: GRAM('1'),
            body: mintBody({ nameHash: h, owner: alice.address, expiresAt: 0,
                             isReserved: false, emojiCount: 1,
                             individualContent: uriSuffixCell('\u{1F984}') }) });
        st = await itemState(s.bc, item);
        log(`2. released        owner=${eq(st.owner)} expiresAt=${st.expiresAt} reserved=${st.isReserved}`);
        expect(st.owner!.equals(alice.address)).toBe(true);
        expect(st.isReserved).toBe(false);
        expect(st.expiresAt).toBe(0);

        // 3. Alice tries to sell it on a marketplace (a genuine TEP-62 transfer).
        //    R28/E already measured this: the collection door forces syncNonce 0,
        //    so the item answers 423 ERR_NOT_IN_SYNC and CANNOT be traded at all.
        const tr = await alice.send({ to: item, value: GRAM('0.5'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
        st = await itemState(s.bc, item);
        log(`3. Alice -> Bob    transfer exit=${exitOf(tr, item)} (423 = ERR_NOT_IN_SYNC)  owner=${eq(st.owner)}`);
        expect(exitOf(tr, item)).toBe(423);
        expect(st.owner!.equals(alice.address)).toBe(true);

        // 4. YEARS LATER the collection admin simply mints it away from Bob.
        s.bc.now = (s.bc.now ?? 0) + 5 * YEAR;
        const seize = await s.admin.send({ to: s.collection, value: GRAM('1'),
            body: mintBody({ nameHash: h, owner: mallory.address, expiresAt: 0,
                             isReserved: false, emojiCount: 1,
                             individualContent: uriSuffixCell('\u{1F984}') }) });
        st = await itemState(s.bc, item);
        log(`4. +5y admin Mint  exit=${exitOf(seize, item)}  owner=${eq(st.owner)}   <-- SEIZED`);
        expect(exitOf(seize, item)).toBe(0);
        expect(st.owner!.equals(mallory.address)).toBe(true);

        // ...and it can be re-taken again, and again. Monotone in nothing.
        const again = await s.admin.send({ to: s.collection, value: GRAM('1'),
            body: mintBody({ nameHash: h, owner: s.admin.address, expiresAt: 0,
                             isReserved: true, emojiCount: 1,
                             individualContent: uriSuffixCell('\u{1F984}') }) });
        st = await itemState(s.bc, item);
        log(`5. and again       exit=${exitOf(again, item)}  owner=${eq(st.owner)} reserved=${st.isReserved}`);
        log('   isReserved is write-once ON at FIRST INIT only, so step 5 cannot re-set it;');
        log('   the seizure itself needs no flag.');
        expect(st.owner!.equals(s.admin.address)).toBe(true);
    });

    it('A1-4 the registrar door cannot re-issue a live or permanent name (assertAvailableForIssue)', async () => {
        const NAME = '\u{1F41B}\u{1F41C}';                        // 🐛🐜
        const { h } = await register(s, alice, NAME);
        const until = sigUntil(s.bc);
        const content = uriSuffixCell(NAME);
        const sig = attest(h, 2, content, s.signer.secretKey, until, s.registrar, s.admin.address,
                           0n, ATT_PURPOSE.adminMint);
        const res = await s.admin.send({
            to: s.registrar, value: ADMIN_PATH_VALUE,
            body: adminMintBody({ nameHash: h, owner: mallory.address, emojiCount: 2, numYears: 1,
                                  content, rawName: nameCell(NAME), sigValidUntil: until, signature: sig }),
        });
        log(`AdminMint over a LIVE name -> exit ${exitOf(res, s.registrar)}   (434 = ERR_NAME_UNAVAILABLE)`);
        expect(exitOf(res, s.registrar)).toBe(434);
        const owner = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
        expect(owner!.equals(alice.address)).toBe(true);
    });

    it('A1-5 the item has NO admin at all — `collection` is genesis state hashed into the address', async () => {
        const src = require('fs').readFileSync('contracts/emoji_nft_item.tolk', 'utf8') as string;
        // Nothing writes storage.collection anywhere in the item.
        const writes = src.split('\n').filter(l => /storage\.collection\s*=/.test(l));
        log(`writes to storage.collection in emoji_nft_item.tolk: ${writes.length}`);
        expect(writes.length).toBe(0);
        expect(/ERR_NOT_ADMIN/.test(src)).toBe(false);
        log('So an item obeys exactly one contract for its whole life, and which one');
        log('is fixed by the address derivation. That is the strongest property here.');
    });
});
