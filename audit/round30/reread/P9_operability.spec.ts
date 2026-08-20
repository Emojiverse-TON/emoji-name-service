// R30-reread P9. The three flows the whole product rests on, driven end to end
// at the values real wallets actually attach, and the escrow invariant.
//
//   1. transfer at Tonkeeper's hardcoded 0.05 and MyTonWallet's 0.1 — does the
//      item -> collection -> registrar relay complete and the registry follow?
//   2. both TEP-81 client models converge on the same item and the item answers
//      (R7-21 root-agnosticism, R9-1 / R12 / R23-EMJ).
//   3. auction: escrowedTotal / liveLots must equal a fresh walk after every step.
import { describe, it, beforeAll, expect } from 'vitest';
import { Address, beginCell, toNano, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    deployStack, Stack, wireCollection, regNameHash, nameCell, uriSuffixCell,
    attest, sigUntil, registerOps, exitOf, rejectionCode, ATT_PURPOSE,
} from '../../../tests/_fixture';
import {
    commitBody, revealBody, commitmentHash, DEFAULT_COMMIT_MIN_DELAY,
    startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody,
} from '../../../wrappers/EmojiRegistrarV4';
import { transferBody, itemSetRecordBody } from '../../../wrappers/EmojiNft';
import { catId } from '../../../wrappers/EmojiResolverV2';

async function buy(s: Stack, buyer: SandboxContract<TreasuryContract>, name: string) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    const salt = BigInt('0x' + Buffer.from(name).toString('hex')) + 1n;
    await buyer.send({ to: s.registrar, value: toNano('0.1'),
        body: commitBody(commitmentHash(h, salt, buyer.address)) });
    s.bc.now = (s.bc.now ?? 0) + DEFAULT_COMMIT_MIN_DELAY + 5;
    const sig = attest(h, 2, content, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address);
    const ops = await registerOps(s.bc, s.registrar, name);
    const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
        [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
    const r = await buyer.send({ to: s.registrar, value: price + ops + toNano('0.3'),
        body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1,
            sigValidUntil: sigUntil(s.bc), newOwner: buyer.address, referrer: null,
            rawName: nameCell(name), content, signature: sig }) });
    expect(rejectionCode(r, s.registrar, buyer.address)).toBe(0);
    return h;
}

const ownerOf = async (s: Stack, h: bigint) => {
    const r = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]);
    return (r.stack[0] as any).type === 'slice'
        ? (r.stack[0] as any).cell.beginParse().loadAddress().toString() : null;
};

describe('R30 P9 — operability', () => {
    let s: Stack;
    beforeAll(async () => { s = await deployStack({}); await wireCollection(s as any); });

    it('1 · transfer at 0.05 (Tonkeeper) and 0.1 (MyTonWallet): the registry follows', async () => {
        for (const [wallet, value] of [['Tonkeeper 0.05', '0.05'], ['MyTonWallet 0.1', '0.1']] as const) {
            const name = wallet.startsWith('Tonkeeper') ? '🐶🐱' : '🦄🐸';
            const seller = await s.bc.treasury('p9s' + value);
            const buyer2 = await s.bc.treasury('p9b' + value);
            const h = await buy(s, seller, name);
            const item = s.itemAddr(h);
            expect(await ownerOf(s, h)).toBe(seller.address.toString());

            const r = await seller.send({ to: item, value: toNano(value), body: transferBody({
                newOwner: buyer2.address, responseDestination: seller.address,
                forwardTonAmount: 0n, forwardPayload: null,
            }) as any });
            const itemExit = exitOf(r, item);
            const colExit = exitOf(r, s.collection);
            const regExit = exitOf(r, s.registrar);
            const after = await ownerOf(s, h);
            const bal = (await s.bc.getContract(item)).balance;
            console.log(`${wallet.padEnd(16)} item=${itemExit} collection=${colExit} registrar=${regExit}` +
                        `  registryOwner=${after === buyer2.address.toString() ? 'BUYER ✓' : 'STALE ✗'}` +
                        `  itemBalance=${bal}`);
            expect(itemExit).toBe(0);
            expect(after).toBe(buyer2.address.toString());
            expect(bal).toBeGreaterThanOrEqual(50000000n);   // ITEM_MIN_STORAGE
        }
    }, 300_000);

    it('1b · a SELF-transfer keeps the records; a real sale wipes them', async () => {
        const alice = await s.bc.treasury('p9alice');
        const bob = await s.bc.treasury('p9bob');
        const h = await buy(s, alice, '🌈✨');
        const item = s.itemAddr(h);
        const rec = beginCell().storeUint(0x9fd3, 16).storeUint(0, 8)
            .storeAddress(alice.address).storeUint(0, 8).endCell();
        await alice.send({ to: item, value: toNano('0.1'),
            body: itemSetRecordBody({ category: catId('wallet'), record: rec }) });
        const count = async () => (await s.bc.runGetMethod(item, 'get_records', [])).stackReader.readNumber();
        expect(await count()).toBe(1);

        const self = await alice.send({ to: item, value: toNano('0.1'), body: transferBody({
            newOwner: alice.address, responseDestination: alice.address, forwardTonAmount: 0n,
            forwardPayload: null }) as any });
        console.log('self-transfer exit', exitOf(self, item), 'records after', await count());
        expect(await count()).toBe(1);

        const sale = await alice.send({ to: item, value: toNano('0.1'), body: transferBody({
            newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n,
            forwardPayload: null }) as any });
        console.log('sale exit', exitOf(sale, item), 'records after', await count());
        expect(await count()).toBe(0);
    }, 300_000);

    it('2 · both TEP-81 client models converge on the same item, and the item answers', async () => {
        const holder = await s.bc.treasury('p9holder');
        const name = '🐙🐳';
        const h = await buy(s, holder, name);
        const item = s.itemAddr(h);
        const rec = beginCell().storeUint(0x9fd3, 16).storeUint(0, 8)
            .storeAddress(holder.address).storeUint(0, 8).endCell();
        await holder.send({ to: item, value: toNano('0.1'),
            body: itemSetRecordBody({ category: catId('wallet'), record: rec }) });

        const nb = Buffer.from(name, 'utf8');
        const q = (prefix: number[]) => {
            const b = beginCell();
            for (const x of prefix) b.storeUint(x, 8);
            for (const x of nb) b.storeUint(x, 8);
            b.storeUint(0, 8);
            return b.endCell();
        };
        const Z = (str: string) => [0, ...Buffer.from(str, 'utf8')];
        const models: [string, Cell][] = [
            ['zone-table   "\\0<label>\\0"',        q([0])],
            ['root-walking "\\0emoji\\0<label>\\0"', q([...Z('emoji'), 0])],
            ['alias        "\\0emj\\0<label>\\0"',   q([...Z('emj'), 0])],
            ['item-parent  "<label>\\0"',            q([])],
        ];
        for (const [label, cell] of models) {
            const r = await s.bc.runGetMethod(s.collection, 'dnsresolve',
                [{ type: 'slice', cell } as any, { type: 'int', value: 0n } as any]);
            const bits = Number((r.stack[0] as any).value);
            const rc = (r.stack[1] as any);
            let dest = 'NOT FOUND';
            if (rc.type === 'cell') {
                const sl = (rc.cell as Cell).beginParse();
                expect(sl.loadUint(16)).toBe(0xba93);
                dest = sl.loadAddress().toString();
            }
            const total = cell.bits.length;
            console.log(`${label.padEnd(34)} bits=${bits}/${total} left=${total - bits} -> ${dest === item.toString() ? 'THE ITEM ✓' : dest}`);
            expect(dest).toBe(item.toString());
            expect(total - bits).toBe(8);   // exactly the trailing separator for the item
        }
        // and the item answers the leftover "\0"
        const leftover = beginCell().storeUint(0, 8).endCell();
        const ir = await s.bc.runGetMethod(item, 'dnsresolve',
            [{ type: 'slice', cell: leftover } as any,
             { type: 'int', value: catId('wallet') } as any]);
        console.log('item dnsresolve("\\0", wallet) ->', ir.stack.map((e: any) => e.type),
                    'bits', (ir.stack[0] as any).value);
        expect((ir.stack[1] as any).type).toBe('cell');
    }, 300_000);

    it('3 · auction: escrowedTotal and liveLots track a fresh walk at every step', async () => {
        const bidder1 = await s.bc.treasury('p9bid1');
        const bidder2 = await s.bc.treasury('p9bid2');
        const name = '🎯';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const sig = attest(h, 1, content, s.signer.secretKey, sigUntil(s.bc), s.registrar,
                           s.admin.address, 0n, ATT_PURPOSE.startAuction);
        const startBid = toNano('150');
        const st = async () => {
            const e = (await s.bc.runGetMethod(s.registrar, 'totalEscrowedBids', [])).stackReader.readBigNumber();
            const l = (await s.bc.runGetMethod(s.registrar, 'liveAuctionCount', [])).stackReader.readNumber();
            const f = (await s.bc.runGetMethod(s.registrar, 'freeBalance', [])).stackReader.readBigNumber();
            return { escrow: e, lots: l, free: f };
        };
        console.log('before        ', await st());
        const a = await s.admin.send({ to: s.registrar, value: toNano('1.2'), body: startAuctionBody({
            nameHash: h, emojiCount: 1, numYears: 1, startBid, duration: 21600,
            sigValidUntil: sigUntil(s.bc), rawName: nameCell(name), content, signature: sig }) });
        console.log('after start   ', await st(), 'exit', exitOf(a, s.registrar));
        expect((await st()).lots).toBe(1);
        expect((await st()).escrow).toBe(0n);

        await bidder1.send({ to: s.registrar, value: startBid, body: placeBidBody(h) });
        console.log('after bid1    ', await st());
        expect((await st()).escrow).toBe(startBid);

        const raise = startBid + startBid * 500n / 10000n;
        const b2 = await bidder2.send({ to: s.registrar, value: raise, body: placeBidBody(h) });
        const s2 = await st();
        console.log('after bid2    ', s2, 'bidder1 refunded?',
            b2.transactions.some((t: any) => t.inMessage?.info?.dest?.toString() === bidder1.address.toString()));
        expect(s2.escrow).toBe(raise);

        s.bc.now = (s.bc.now ?? 0) + 21600 + 3600 + 10;
        const settler = await s.bc.treasury('p9settler');
        const set = await settler.send({ to: s.registrar, value: toNano('0.1'), body: settleAuctionBody(h) });
        const s3 = await st();
        console.log('after settle  ', s3, 'exit', exitOf(set, s.registrar));
        expect(s3.escrow).toBe(0n);
        expect(s3.lots).toBe(0);
        expect(await ownerOf(s, h)).toBe(bidder2.address.toString());
        const nd = await s.bc.runGetMethod(s.itemAddr(h), 'get_nft_data', []);
        console.log('hammer item deployed, exit', nd.exitCode,
                    'owner', (nd.stack[3] as any).cell.beginParse().loadAddress().toString() === bidder2.address.toString() ? 'WINNER ✓' : 'WRONG');
        // and the term runs from the hammer, not the settle
        const exp = (await s.bc.runGetMethod(s.registrar, 'expiryOf', [{ type: 'int', value: h } as any])).stackReader.readNumber();
        console.log('expiry - now =', exp - (s.bc.now ?? 0), 'seconds (1y = 31536000)');
    }, 600_000);
});
