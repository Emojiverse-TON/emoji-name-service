// R30-reread P12. The two seizure properties the whole NFT layer rests on,
// measured rather than read off a comment.
//
//  A) The COLLECTION ADMIN cannot take a live, registrar-issued name.
//     (R7-2 / R7-10: the reassign guard runs only when `!authoritative`, and an
//      admin Mint is stamped non-authoritative by the collection.)
//  B) `AdoptItem` — PERMISSIONLESS — cannot hand a marketplace buyer's NFT back
//     to the seller. (R14-3: the nonce partitions the divergence space.)
import { describe, it, beforeAll, expect } from 'vitest';
import { beginCell, toNano, Address } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    deployStack, Stack, wireCollection, regNameHash, nameCell, uriSuffixCell,
    attest, sigUntil, registerOps, exitOf, rejectionCode, GRACE, YEAR,
} from '../../../tests/_fixture';
import { commitBody, revealBody, commitmentHash, adoptItemBody,
         DEFAULT_COMMIT_MIN_DELAY } from '../../../wrappers/EmojiRegistrarV4';
import { mintBody, transferBody, snakeCell, uriPrefixCell } from '../../../wrappers/EmojiNft';

async function buy(s: Stack, buyer: SandboxContract<TreasuryContract>, name: string, years = 1) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    const salt = BigInt('0x' + Buffer.from(name).toString('hex')) + 7n;
    await buyer.send({ to: s.registrar, value: toNano('0.1'),
        body: commitBody(commitmentHash(h, salt, buyer.address)) });
    s.bc.now = (s.bc.now ?? 0) + DEFAULT_COMMIT_MIN_DELAY + 5;
    const sig = attest(h, 2, content, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address);
    const ops = await registerOps(s.bc, s.registrar, name);
    const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
        [{ type: 'int', value: 2n } as any, { type: 'int', value: BigInt(years) } as any])).stackReader.readBigNumber();
    const r = await buyer.send({ to: s.registrar, value: price + ops + toNano('0.3'),
        body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: years,
            sigValidUntil: sigUntil(s.bc), newOwner: buyer.address, referrer: null,
            rawName: nameCell(name), content, signature: sig }) });
    expect(rejectionCode(r, s.registrar, buyer.address)).toBe(0);
    return h;
}
const itemOwner = async (s: Stack, h: bigint) => {
    const r = await s.bc.runGetMethod(s.itemAddr(h), 'get_nft_data', []);
    const e = r.stack[3] as any;
    return e.type === 'slice' ? e.cell.beginParse().loadAddress().toString() : null;
};
const regOwner = async (s: Stack, h: bigint) => {
    const r = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]);
    return (r.stack[0] as any).type === 'slice'
        ? (r.stack[0] as any).cell.beginParse().loadAddress().toString() : null;
};

describe('R30 P12 — seizure properties', () => {
    let s: Stack;
    beforeAll(async () => { s = await deployStack({}); await wireCollection(s as any); });

    it('A · a collection-ADMIN Mint over a LIVE registrar-issued name is refused (411)', async () => {
        const alice = await s.bc.treasury('p12alice');
        const mallory = await s.bc.treasury('p12mallory');
        const h = await buy(s, alice, '🏰🗝️');
        expect(await itemOwner(s, h)).toBe(alice.address.toString());

        // the collection admin tries every lever it has
        const attempts: [string, any][] = [
            ['plain reassign',      { isReserved: false, syncNonce: 1, adopt: false }],
            ['claiming adopt',      { isReserved: false, syncNonce: 1, adopt: true }],
            ['claiming reserved',   { isReserved: true,  syncNonce: 1, adopt: false }],
            ['nonce 0',             { isReserved: false, syncNonce: 0, adopt: false }],
            ['a huge nonce',        { isReserved: false, syncNonce: 999999, adopt: false }],
        ];
        for (const [label, extra] of attempts) {
            const r = await s.admin.send({ to: s.collection, value: toNano('1'), body: mintBody({
                nameHash: h, owner: mallory.address, expiresAt: (s.bc.now ?? 0) + YEAR,
                emojiCount: 2, individualContent: uriSuffixCell('🏰🗝️'), ...extra,
            }) as any });
            const item = exitOf(r, s.itemAddr(h));
            const owner = await itemOwner(s, h);
            console.log(`admin Mint (${label.padEnd(16)}) collection=${exitOf(r, s.collection)} item=${item}` +
                        `  itemOwner=${owner === alice.address.toString() ? 'ALICE ✓' : 'MALLORY ✗'}`);
            expect(owner).toBe(alice.address.toString());
        }
        expect(await regOwner(s, h)).toBe(alice.address.toString());
    }, 600_000);

    it('B · AdoptItem cannot hand a marketplace buyer\'s NFT back to the seller', async () => {
        const seller = await s.bc.treasury('p12seller');
        const buyer = await s.bc.treasury('p12buyer');
        const attacker = await s.bc.treasury('p12att');
        const h = await buy(s, seller, '💎🔨');
        const item = s.itemAddr(h);

        // a genuine marketplace sale
        await seller.send({ to: item, value: toNano('0.1'), body: transferBody({
            newOwner: buyer.address, responseDestination: seller.address,
            forwardTonAmount: 0n, forwardPayload: null }) as any });
        expect(await itemOwner(s, h)).toBe(buyer.address.toString());
        expect(await regOwner(s, h)).toBe(buyer.address.toString());

        // the attacker fires the permissionless repair
        const a = await attacker.send({ to: s.registrar, value: toNano('0.6'), body: adoptItemBody(h) });
        const itemExit = exitOf(a, item);
        console.log('AdoptItem after an honest sale: registrar=', exitOf(a, s.registrar),
                    'item=', itemExit, '(421 = ERR_ALREADY_IN_SYNC)',
                    ' itemOwner=', (await itemOwner(s, h)) === buyer.address.toString() ? 'BUYER ✓' : 'SELLER ✗');
        expect(await itemOwner(s, h)).toBe(buyer.address.toString());
        expect(itemExit).toBe(421);
    }, 600_000);

    it('B2 · ...even when the relay was DROPPED and the registry still names the seller', async () => {
        // Manufacture the R17-3 shape: an item stamped nonce 0 by an admin mint on
        // a name the registrar has never issued, then sold. Its relay is dropped by
        // F-12, so the registry never learns — and the item refuses the trade at all.
        const idx = regNameHash('🧿🪬');
        const holder = await s.bc.treasury('p12hold');
        const other = await s.bc.treasury('p12other');
        await s.admin.send({ to: s.collection, value: toNano('1'), body: mintBody({
            nameHash: idx, owner: holder.address, expiresAt: (s.bc.now ?? 0) + YEAR,
            isReserved: false, emojiCount: 2, syncNonce: 5,
            individualContent: uriSuffixCell('🧿🪬'),
        }) as any });
        const item = s.itemAddr(idx);
        console.log('admin-minted item owner', await itemOwner(s, idx));
        const t = await holder.send({ to: item, value: toNano('0.1'), body: transferBody({
            newOwner: other.address, responseDestination: holder.address,
            forwardTonAmount: 0n, forwardPayload: null }) as any });
        console.log('transfer of a nonce-0 item ->', exitOf(t, item), '(423 = ERR_NOT_IN_SYNC)');
        expect(exitOf(t, item)).toBe(423);
        expect(await itemOwner(s, idx)).toBe(holder.address.toString());
    }, 600_000);
});
