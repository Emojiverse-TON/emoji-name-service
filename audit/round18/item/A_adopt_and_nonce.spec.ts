// R18 · I1 (R17-1, HIGH) and I4 (R17-3, MEDIUM-HIGH), with the over-fix controls
// for both — including the interaction that makes I4 a pause rather than a new
// brick, which is the one thing the R17 refuter said the finder had missed.
//
// Everything runs against contracts/emoji_nft_item.tolk AS BUILT.
import { describe, it, expect } from 'vitest';
import { beginCell, Address } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import {
    stack, wireCollection, register, expiryOf, R18Stack, GRAM, YEAR, exitOrRefusal,
    conformantTransfer, readNftDataStrict, readNftDataLenient, nonceOf, recordCountOf,
    registrarOwnerOf, short, ITEM_CODE, CATEGORY_WALLET, dnsresolveRaw,
} from './_r18';
import { adoptItemBody, ADOPT_ITEM_MIN_VALUE, regNameHash } from '../../../wrappers/EmojiRegistrarV4';
import { mintBody, itemInitStateCell, itemSetRecordBody } from '../../../wrappers/EmojiNft';
import { uriSuffixCell } from '../../../tests/_fixture';

const NAME_A = '\u{1F680}\u{1F319}';    // 🚀🌙
const NAME_B = '\u{1F680}\u{1F41B}';    // 🚀🐛
const SINGLE = '\u{1F680}';             // 🚀

const walletRecord = (a: Address) =>
    beginCell().storeUint(0x9fd3, 16).storeAddress(a).storeUint(0, 8).endCell();

/** The 0.06 GRAM permissionless shell R17-1 measured: a correct item account at
 *  a name's derived address, holding `owner == null`. */
async function deployOrphanShell(s: R18Stack, h: bigint, who: SandboxContract<TreasuryContract>) {
    const addr = s.itemAddr(h);
    await s.bc.sendMessage(internal({
        from: who.address, to: addr, value: GRAM('0.06'), body: beginCell().endCell(),
        stateInit: { code: ITEM_CODE(), data: itemInitStateCell(h, s.collection) },
    }));
    return addr;
}

/** R17-3's D7 route, the ONLY source of a nonce-0 item: register while the
 *  registrar's nftCollection is still null (so nothing mints), wire it, then
 *  "repair" with a collection-admin Mint — which stamps syncNonce 0 (R13X-2). */
async function nonce0Item(s: any, name: string, owner: SandboxContract<TreasuryContract>) {
    const { h } = await register(s, name, 2, owner);
    await wireCollection(s);
    const expiry = await expiryOf(s, h);
    await s.admin.send({ to: s.collection, value: GRAM('0.5'), body: mintBody({
        nameHash: h, owner: owner.address, expiresAt: expiry, isReserved: false,
        emojiCount: 2, syncNonce: 1, individualContent: uriSuffixCell(name) }) });
    return { h, item: s.itemAddr(h) };
}

describe('I1 — AdoptItem repairs a never-minted item (R17-1, HIGH)', () => {

    it('EVIDENCE-1 — the paid-for name with no NFT: adopt answered 405 forever, now it first-inits', async () => {
        const s = await stack(false);                 // collection deployed, NOT wired
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');

        const { h } = await register(s, NAME_A, 2, alice);
        const item = s.itemAddr(h);
        const acct = await s.bc.getContract(item);
        console.log(`\n  --- R17-1's state: registered, paid for, no NFT ---`);
        console.log(`  registry ownerOf   : ${short(await registrarOwnerOf(s.bc, s.registrar, h))}`);
        console.log(`  item account       : ${acct.accountState?.type ?? 'uninit'}  balance ${acct.balance}`);
        expect((await registrarOwnerOf(s.bc, s.registrar, h))!.toString()).toBe(alice.address.toString());

        // the operator recovers: wire the collection, then run the documented repair
        await wireCollection(s);
        const rep = await alice.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.2'),
            body: adoptItemBody(h) });
        const itemExit = exitOrRefusal(rep, item);
        const after = await readNftDataStrict(s.bc, item);
        console.log(`  AdoptItem -> item exit : ${itemExit}     (this line was 405 ERR_NOT_INIT, permanently)`);
        console.log(`  item owner             : ${after.ok ? short(after.value!.owner) : after.error}`);
        console.log(`  item nonce             : ${await nonceOf(s.bc, item)}`);
        expect(itemExit).toBe(0);
        expect(after.value!.init).toBe(true);
        expect(after.value!.owner!.toString()).toBe(alice.address.toString());
        expect(await nonceOf(s.bc, item)).toBe(1);

        // and it is a working name, not a husk
        const tr = await alice.send({ to: item, value: GRAM('0.4'),
            body: conformantTransfer(bob.address, alice.address) });
        console.log(`  the repaired item TRANSFERS : exit ${exitOrRefusal(tr, item)}, ` +
            `registry follows to ${short(await registrarOwnerOf(s.bc, s.registrar, h))}`);
        expect(exitOrRefusal(tr, item)).toBe(0);
        expect((await registrarOwnerOf(s.bc, s.registrar, h))!.toString()).toBe(bob.address.toString());

        // idempotency is unchanged: the record's own nonce now matches
        const again = await alice.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.2'),
            body: adoptItemBody(h) });
        console.log(`  a second AdoptItem          : item exit ${exitOrRefusal(again, item)} (421, unchanged)`);
        expect(exitOrRefusal(again, item)).toBe(421);
    });

    it('EVIDENCE-2 — the 0.06 GRAM shell a STRANGER deployed is repairable too', async () => {
        const s = await stack(false);
        const alice = await s.bc.treasury('alice');
        const mallory = await s.bc.treasury('mallory');
        const { h } = await register(s, NAME_B, 2, alice);

        const item = await deployOrphanShell(s, h, mallory);
        const acct = await s.bc.getContract(item);
        const pre = await readNftDataLenient(s.bc, item);
        console.log(`\n  stranger deployed the shell for 0.06 GRAM: state=${acct.accountState?.type},` +
            ` init=${pre.value!.init}, owner=${short(pre.value!.owner)}`);
        expect(acct.accountState?.type).toBe('active');
        expect(pre.value!.init).toBe(false);

        await wireCollection(s);
        const rep = await mallory.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.2'),
            body: adoptItemBody(h) });
        const after = await readNftDataLenient(s.bc, item);
        console.log(`  AdoptItem over the shell : item exit ${exitOrRefusal(rep, item)}, ` +
            `owner -> ${short(after.value!.owner)}  (the registry's owner, not the deployer's)`);
        expect(exitOrRefusal(rep, item)).toBe(0);
        expect(after.value!.owner!.toString()).toBe(alice.address.toString());
        expect(after.value!.owner!.toString()).not.toBe(mallory.address.toString());
    });

    it('CTRL-1 (over-fix) — adopt on a genuinely divergent IN-SYNC item still refuses 421', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const { h, item } = await register(s, NAME_A, 2, alice);
        await alice.send({ to: item, value: GRAM('0.4'), body: conformantTransfer(bob.address, alice.address) });
        expect(await nonceOf(s.bc, item)).toBe(1);

        const r = await alice.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.2'),
            body: adoptItemBody(h) });
        const owner = await readNftDataStrict(s.bc, item);
        console.log(`\n  in-sync item, adopt attempted : item exit ${exitOrRefusal(r, item)} (ERR_ALREADY_IN_SYNC)`);
        console.log(`  owner unchanged               : ${short(owner.value!.owner)}`);
        expect(exitOrRefusal(r, item)).toBe(421);
        expect(owner.value!.owner!.toString()).toBe(bob.address.toString());
    });

    it('CTRL-2 (over-fix) — a SAME-OWNER adopt keeps the holder\'s records and their resolution', async () => {
        const s = await stack(false);
        const alice = await s.bc.treasury('alice');
        const { h, item } = await nonce0Item(s, NAME_A, alice);
        await alice.send({ to: item, value: GRAM('0.3'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecord(alice.address) }) });
        const before = await recordCountOf(s.bc, item);
        console.log(`\n  out-of-step item (nonce ${await nonceOf(s.bc, item)}), owner set 1 record: count=${before}`);
        expect(before).toBe(1);

        const r = await alice.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.2'),
            body: adoptItemBody(h) });
        const after = await recordCountOf(s.bc, item);
        const res = await dnsresolveRaw(s.bc, item, Buffer.from('\0', 'binary'), CATEGORY_WALLET);
        console.log(`  same-owner adopt : exit ${exitOrRefusal(r, item)}, records ${before} -> ${after}, ` +
            `dnsresolve bits=${res.bits} slot1=${res.kind}`);
        expect(exitOrRefusal(r, item)).toBe(0);
        expect(after).toBe(1);
        expect(res.kind).toBe('VmStkCell');
    });

    it('CTRL-3 (over-fix) — a reserved foundation single is still 403', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const h = regNameHash(SINGLE);
        await s.admin.send({ to: s.collection, value: GRAM('0.3'), body: mintBody({
            nameHash: h, owner: s.admin.address, expiresAt: 0, isReserved: true,
            emojiCount: 1, syncNonce: 1, individualContent: uriSuffixCell(SINGLE) }) });
        const item = s.itemAddr(h);
        const rec = await s.bc.runGetMethod(item, 'get_name_record', []);
        rec.stackReader.readNumber();
        console.log(`\n  reserved single: isReserved=${rec.stackReader.readBoolean()}, nonce=${await nonceOf(s.bc, item)}`);

        const tr = await s.admin.send({ to: item, value: GRAM('0.4'),
            body: conformantTransfer(alice.address, s.admin.address) });
        console.log(`  AskTransfer     : exit ${exitOrRefusal(tr, item)}  ` +
            `(403 ERR_RESERVED — checked BEFORE the new nonce guard, so the wallet-visible error is unchanged)`);
        expect(exitOrRefusal(tr, item)).toBe(403);
    });
});

describe('I4 — a nonce-0 item must not trade (R17-3)', () => {

    it('EVIDENCE — the D7 nonce-0 sale is refused 423, so the reversal never starts', async () => {
        const s = await stack(false);
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const { h, item } = await nonce0Item(s, NAME_A, alice);
        console.log(`\n  nonce-0 item created via the only route there is: nonce=${await nonceOf(s.bc, item)}`);
        expect(await nonceOf(s.bc, item)).toBe(0);

        const tr = await alice.send({ to: item, value: GRAM('0.4'),
            body: conformantTransfer(bob.address, alice.address) });
        const owner = await readNftDataStrict(s.bc, item);
        console.log(`  the nonce-0 sale      : exit ${exitOrRefusal(tr, item)} (ERR_NOT_IN_SYNC 423)`);
        console.log(`  item owner unchanged  : ${short(owner.value!.owner)}`);
        console.log(`  registry owner        : ${short(await registrarOwnerOf(s.bc, s.registrar, h))}`);
        expect(exitOrRefusal(tr, item)).toBe(423);
        expect(owner.value!.owner!.toString()).toBe(alice.address.toString());
    });

    it('THE I1<->I4 INTERACTION — nonce-0 is a PAUSE: adopt re-stamps it and the same item then sells', async () => {
        const s = await stack(false);
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const mal = await s.bc.treasury('mallory');
        const { h, item } = await nonce0Item(s, NAME_A, alice);
        expect(exitOrRefusal(await alice.send({ to: item, value: GRAM('0.4'),
            body: conformantTransfer(bob.address, alice.address) }), item)).toBe(423);

        // permissionless — anyone can un-stick it, and the owner it writes is the
        // registry's, which for a name nobody has sold is still alice.
        await mal.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.2'), body: adoptItemBody(h) });
        console.log(`\n  AdoptItem re-stamp: nonce 0 -> ${await nonceOf(s.bc, item)}`);
        expect(await nonceOf(s.bc, item)).toBe(1);

        const tr = await alice.send({ to: item, value: GRAM('0.4'),
            body: conformantTransfer(bob.address, alice.address) });
        console.log(`  alice then sells  : exit ${exitOrRefusal(tr, item)}, ` +
            `registry -> ${short(await registrarOwnerOf(s.bc, s.registrar, h))}   <- no value lost, no brick`);
        expect(exitOrRefusal(tr, item)).toBe(0);
        expect((await registrarOwnerOf(s.bc, s.registrar, h))!.toString()).toBe(bob.address.toString());
    });

    it('RESIDUAL (honest) — an admin-minted item for a name the REGISTRY does not know is now frozen', async () => {
        const s = await stack();
        const bob = await s.bc.treasury('bob');
        const carol = await s.bc.treasury('carol');
        const mal = await s.bc.treasury('mallory');
        const h = regNameHash(NAME_B);
        await s.admin.send({ to: s.collection, value: GRAM('0.5'), body: mintBody({
            nameHash: h, owner: bob.address, expiresAt: s.bc.now! + YEAR, isReserved: false,
            emojiCount: 2, individualContent: uriSuffixCell(NAME_B) }) });
        const item = s.itemAddr(h);
        const isReg = (await s.bc.runGetMethod(s.registrar, 'isRegistered',
            [{ type: 'int', value: h } as any])).stackReader.readNumber();
        console.log(`\n  seeded giveaway item: nonce=${await nonceOf(s.bc, item)}, registry isRegistered=${isReg}`);

        const tr = await bob.send({ to: item, value: GRAM('0.4'),
            body: conformantTransfer(carol.address, bob.address) });
        const ad = await mal.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.2'),
            body: adoptItemBody(h) });
        console.log(`  transfer : exit ${exitOrRefusal(tr, item)} (423)`);
        console.log(`  the un-stick is unavailable: registrar exit ${exitOrRefusal(ad, s.registrar)} ` +
            `(ERR_NAME_NOT_FOUND, refunded) -> nonce still ${await nonceOf(s.bc, item)}`);
        console.log(`  => I1 repairs an orphan the REGISTRY knows about. It cannot repair one it does`);
        console.log(`     not, because AdoptItem's only source of truth is the record. The remaining`);
        console.log(`     mitigation is on the collection (force isReserved on the admin Mint door),`);
        console.log(`     which is not this file. Recorded, not fixed.`);
        expect(exitOrRefusal(tr, item)).toBe(423);
        expect(await nonceOf(s.bc, item)).toBe(0);
    });

    it('CTRL-4 (over-fix) — a NORMAL in-sync sale is untouched and the registry still follows', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const { h, item } = await register(s, NAME_A, 2, alice);
        const tr = await alice.send({ to: item, value: GRAM('0.4'),
            body: conformantTransfer(bob.address, alice.address) });
        const owner = await readNftDataStrict(s.bc, item);
        console.log(`\n  in-sync nonce=${await nonceOf(s.bc, item)}  transfer exit ${exitOrRefusal(tr, item)}` +
            `  item owner ${short(owner.value!.owner)}` +
            `  registry ${short(await registrarOwnerOf(s.bc, s.registrar, h))}`);
        expect(exitOrRefusal(tr, item)).toBe(0);
        expect(owner.value!.owner!.toString()).toBe(bob.address.toString());
        expect((await registrarOwnerOf(s.bc, s.registrar, h))!.toString()).toBe(bob.address.toString());
    });
});
