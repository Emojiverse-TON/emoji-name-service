// R17 REFUTATION PASS — CANDIDATE 1, question (e).
// Drive the PROPOSED fix — `assert(storage.syncNonce != 0)` in AskTransfer —
// against its over-fix controls. The patched item is an AUDIT-ONLY COPY
// (audit/round17/refute-high/_patched_item.tolk, code hash 740A2D8D3E7C901D);
// contracts/ is untouched.
import { describe, it, expect } from 'vitest';
import { beginCell } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, Cell } from '@ton/core';
import { deployStackWithItem, PATCHED_ITEM_CODE, ITEM_CODE } from './_stack';
import {
    GRAM, YEAR, GRACE, regNameHash, uriSuffixCell, attest, sigUntil, registerOps, exitOrRefusal,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, setNftCollectionBody, adoptItemBody,
    ADOPT_ITEM_MIN_VALUE,
} from '../../../wrappers/EmojiRegistrarV4';
import { mintBody, transferBody , announceMinterBody } from '../../../wrappers/EmojiNft';

const NAME = '\u{1F680}\u{1F319}';
const NAME2 = '\u{1F680}\u{1F41B}';
const short = (a: any) => (a ? a.toString().slice(0, 10) + '…' : 'null');

async function num(bc: Blockchain, a: Address, m: string, args: bigint[] = []) {
    const r = await bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: v } as any)));
    return r.stackReader.readBigNumber();
}
async function nonceOf(bc: Blockchain, it: Address) {
    const r = await bc.runGetMethod(it, 'get_tier', []);
    r.stackReader.readNumber(); return r.stackReader.readNumber();
}
async function ownerOfItem(bc: Blockchain, it: Address) {
    const r = await bc.runGetMethod(it, 'get_nft_data', []);
    r.stackReader.readBoolean(); r.stackReader.readBigNumber(); r.stackReader.readAddress();
    return r.stackReader.readAddressOpt();
}
async function reg(s: any, name: string, count: number, buyer: SandboxContract<TreasuryContract>) {
    const h = regNameHash(name), content = uriSuffixCell(name), salt = 0x5a17n;
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(h, salt, buyer.address)) });
    s.bc.now! += 120;
    const price = await num(s.bc, s.registrar, 'priceRegister', [BigInt(count), 1n]);
    const ops = await registerOps(s.bc, s.registrar, name);
    const r = await buyer.send({ to: s.registrar, value: price + ops + GRAM('1'),
        body: revealBody({ nameHash: h, salt, emojiCount: count, numYears: 1,
            newOwner: buyer.address, name, content,
            signature: attest(h, count, content, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address) }) });
    return { h, r };
}
const xfer = (to: Address, resp: Address) => transferBody({
    newOwner: to, responseDestination: resp, forwardTonAmount: 0n,
    forwardPayload: beginCell().storeUint(0, 1).endCell() });

describe('C1b — over-fix controls for assert(storage.syncNonce != 0) in AskTransfer', () => {

    it('CTRL-1 — a normal in-sync item still transfers, and the registry still follows', async () => {
        for (const [label, code] of [['STOCK', ITEM_CODE()], ['PATCHED', PATCHED_ITEM_CODE()]] as const) {
            const s = await deployStackWithItem(code as Cell);
            const alice = await s.bc.treasury('alice'); const bob = await s.bc.treasury('bob');
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
            // R24-4: staging is only half the wiring — the collection must acknowledge.
            await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
            const { h } = await reg(s, NAME, 2, alice);
            const it = s.itemAddr(h);
            const tr = await alice.send({ to: it, value: GRAM('0.3'), body: xfer(bob.address, alice.address) });
            const owner = await ownerOfItem(s.bc, it);
            const regOwner = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
                [{ type: 'int', value: h } as any])).stackReader.readAddress();
            console.log(`  [${label}] in-sync nonce=${await nonceOf(s.bc, it)} transfer exit ` +
                `${exitOrRefusal(tr, it)}  item owner ${short(owner)}  registry owner ${short(regOwner)}`);
            expect(exitOrRefusal(tr, it)).toBe(0);
            expect(owner!.toString()).toBe(bob.address.toString());
            expect(regOwner.toString()).toBe(bob.address.toString());
        }
    });

    it('CTRL-2 — the nonce-0 sale is BLOCKED by the fix, and AdoptItem still un-sticks it', async () => {
        const s = await deployStackWithItem(PATCHED_ITEM_CODE());
        const alice = await s.bc.treasury('alice'); const bob = await s.bc.treasury('bob');
        const mal = await s.bc.treasury('mallory');
        // D7 shape: register with a null collection, wire it, "repair" with an admin Mint.
        const { h } = await reg(s, NAME, 2, alice);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const expiry = Number(await num(s.bc, s.registrar, 'expiryOf', [h]));
        await s.admin.send({ to: s.collection, value: GRAM('0.5'),
            body: mintBody({ nameHash: h, owner: alice.address, expiresAt: expiry, isReserved: false,
                emojiCount: 2, syncNonce: 1, individualContent: uriSuffixCell(NAME) }) });
        const it = s.itemAddr(h);
        console.log(`\n  nonce-0 item created: nonce=${await nonceOf(s.bc, it)} owner=${short(await ownerOfItem(s.bc, it))}`);

        const tr = await alice.send({ to: it, value: GRAM('0.3'), body: xfer(bob.address, alice.address) });
        console.log(`  PATCHED AskTransfer on a nonce-0 item: exit ${exitOrRefusal(tr, it)} (423 = the new guard) ` +
            `owner still ${short(await ownerOfItem(s.bc, it))}`);
        expect(exitOrRefusal(tr, it)).toBe(423);
        expect((await ownerOfItem(s.bc, it))!.toString()).toBe(alice.address.toString());

        // the un-stick: permissionless AdoptItem re-stamps the registry's nonce.
        const ad = await mal.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.15'),
            body: adoptItemBody(h) });
        console.log(`  AdoptItem: item nonce ${await nonceOf(s.bc, it)}  owner ${short(await ownerOfItem(s.bc, it))}`);
        expect(await nonceOf(s.bc, it)).toBe(1);
        const tr2 = await alice.send({ to: it, value: GRAM('0.3'), body: xfer(bob.address, alice.address) });
        const regOwner = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: h } as any])).stackReader.readAddress();
        console.log(`  Alice can now sell: exit ${exitOrRefusal(tr2, it)}  item owner ` +
            `${short(await ownerOfItem(s.bc, it))}  registry owner ${short(regOwner)}   <- NO value lost`);
        expect(exitOrRefusal(tr2, it)).toBe(0);
        expect(regOwner.toString()).toBe(bob.address.toString());
    });

    it('CTRL-3 — THE OVER-FIX COST: an admin-minted item with NO registry record is bricked', async () => {
        const s = await deployStackWithItem(PATCHED_ITEM_CODE());
        const bob = await s.bc.treasury('bob'); const carol = await s.bc.treasury('carol');
        const mal = await s.bc.treasury('mallory');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        // a giveaway / seeded item for a name the REGISTRAR has never heard of, isReserved = false.
        const h2 = regNameHash(NAME2);
        await s.admin.send({ to: s.collection, value: GRAM('0.5'),
            body: mintBody({ nameHash: h2, owner: bob.address, expiresAt: s.bc.now! + YEAR,
                isReserved: false, emojiCount: 2, individualContent: uriSuffixCell(NAME2) }) });
        const it = s.itemAddr(h2);
        console.log(`\n  seeded non-reserved item: nonce=${await nonceOf(s.bc, it)} owner=${short(await ownerOfItem(s.bc, it))} ` +
            `registry isRegistered=${await num(s.bc, s.registrar, 'isRegistered', [h2])}`);
        const tr = await bob.send({ to: it, value: GRAM('0.3'), body: xfer(carol.address, bob.address) });
        console.log(`  PATCHED transfer: exit ${exitOrRefusal(tr, it)}`);
        const ad = await mal.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.15'),
            body: adoptItemBody(h2) });
        console.log(`  the un-stick is unavailable: AdoptItem registrar exit ${exitOrRefusal(ad, s.registrar)} ` +
            `(407 = ERR_NAME_NOT_FOUND, refunded) -> nonce still ${await nonceOf(s.bc, it)}`);
        expect(exitOrRefusal(tr, it)).toBe(423);
        expect(await nonceOf(s.bc, it)).toBe(0);
        console.log(`  => under the fix, this item is PERMANENTLY non-transferable. Today it is sellable.`);

        // and the same shape on the STOCK build, for the delta.
        const s2 = await deployStackWithItem(ITEM_CODE());
        const bob2 = await s2.bc.treasury('bob'); const carol2 = await s2.bc.treasury('carol');
        await s2.admin.send({ to: s2.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s2.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s2.admin.send({ to: s2.collection, value: GRAM('0.2'), body: announceMinterBody() });
        await s2.admin.send({ to: s2.collection, value: GRAM('0.5'),
            body: mintBody({ nameHash: h2, owner: bob2.address, expiresAt: s2.bc.now! + YEAR,
                isReserved: false, emojiCount: 2, individualContent: uriSuffixCell(NAME2) }) });
        const it2 = s2.itemAddr(h2);
        const tr2 = await bob2.send({ to: it2, value: GRAM('0.3'), body: xfer(carol2.address, bob2.address) });
        console.log(`  [STOCK] same item transfers fine: exit ${exitOrRefusal(tr2, it2)} owner ` +
            `${short(await ownerOfItem(s2.bc, it2))}`);
        expect(exitOrRefusal(tr2, it2)).toBe(0);
    });

    it('CTRL-4 — reserved seeds are unaffected (403 before and after)', async () => {
        for (const [label, code] of [['STOCK', ITEM_CODE()], ['PATCHED', PATCHED_ITEM_CODE()]] as const) {
            const s = await deployStackWithItem(code as Cell);
            const bob = await s.bc.treasury('bob');
            const hR = regNameHash('\u{1F680}');
            await s.admin.send({ to: s.collection, value: GRAM('0.5'),
                body: mintBody({ nameHash: hR, owner: s.admin.address, expiresAt: 0, isReserved: true,
                    emojiCount: 1, individualContent: uriSuffixCell('\u{1F680}') }) });
            const it = s.itemAddr(hR);
            const tr = await s.admin.send({ to: it, value: GRAM('0.3'), body: xfer(bob.address, s.admin.address) });
            console.log(`  [${label}] reserved seed transfer exit ${exitOrRefusal(tr, it)} (403 ERR_RESERVED)`);
            expect(exitOrRefusal(tr, it)).toBe(403);
        }
    });

    it('CTRL-5 — a genuinely orphaned nonce-M item (minter rotation) is unaffected by the fix', async () => {
        // The other divergence AdoptItem exists for: item nonce != record nonce but NOT 0.
        // Built by re-issuing after a lapse while the mint hop is dead, then restoring it.
        for (const [label, code] of [['STOCK', ITEM_CODE()], ['PATCHED', PATCHED_ITEM_CODE()]] as const) {
            const s = await deployStackWithItem(code as Cell);
            const alice = await s.bc.treasury('alice'); const bob = await s.bc.treasury('bob');
            const mal = await s.bc.treasury('mallory');
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
            // R24-4: staging is only half the wiring — the collection must acknowledge.
            await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
            const { h } = await reg(s, NAME, 2, alice);
            const it = s.itemAddr(h);
            // rotate the minter away, let the name lapse, re-register to bob: record nonce 2, item nonce 1.
            const { setMinterBody } = await import('../../../wrappers/EmojiNft');
            await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(mal.address) });
            s.bc.now! += YEAR + GRACE + 10;
            await reg(s, NAME, 2, bob);
            console.log(`\n  [${label}] after rotation+re-issue: item nonce ${await nonceOf(s.bc, it)}, ` +
                `registry nonce ${await num(s.bc, s.registrar, 'syncNonceOf', [h])}, item owner ` +
                `${short(await ownerOfItem(s.bc, it))}, registry owner ` +
                `${short((await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any])).stackReader.readAddress())}`);
            // restore the minter so the repair can land, then adopt.
            const { applyMinterBody } = await import('../../../wrappers/EmojiNft');
            await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(s.registrar) });
            const ad = await mal.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.15'),
                body: adoptItemBody(h) });
            console.log(`  [${label}] AdoptItem on the orphan: item nonce ${await nonceOf(s.bc, it)} ` +
                `owner ${short(await ownerOfItem(s.bc, it))}   (unchanged by the AskTransfer guard)`);
            expect(await nonceOf(s.bc, it)).toBe(2);
            expect((await ownerOfItem(s.bc, it))!.toString()).toBe(bob.address.toString());
        }
    });
});
