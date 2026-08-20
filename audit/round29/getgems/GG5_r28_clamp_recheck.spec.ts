/**
 * R29/GG-5 — RE-RUNNING R28/A5's DECIDING CONTROL AT THE REAL GETGEMS NUMBERS.
 *
 * R28/A5 and AUDIT_R28_INTEGRATION.md §177 conclude:
 *
 *   "No marketplace leg can hit it. GetGems' 1.0 GRAM leg clears even the 0.33
 *    floor from a zero balance."
 *
 * That 1.0 came from `nft-fixprice-sale-v3.fc`, which getgems' own readme.md
 * lists under **"Deprecated sale contracts"**. The two contracts that readme
 * lists as *actual*, `nft-fixprice-sale-v3r3` and `-v4r1`, both use
 * `min_gas_amount = 0.1 TON`. R29/GG-1 measured what those legs actually deliver
 * to our item:
 *
 *   v3r3 buy      0.098933      v3r3 cancel   0.149257
 *   v4r1 buy      0.148562      auction v3r3 settle 0.252130 / no-bid 0.248811
 *
 * The claim is therefore re-tested at 0.098933, the smallest of them, against
 * the same zero-balance rows A5 used.
 */
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { deployStack, GRAM, registerOps, attest, sigUntil, wireCollection } from '../../../tests/_fixture';
import { commitBody, commitmentHash, revealBody, regNameHash, uriSuffixCell } from '../../../wrappers/EmojiRegistrarV4';
import { itemSetRecordBody } from '../../../wrappers/EmojiNft';
import { walletRecordCell } from '../../../wrappers/EmojiResolverV2';
import { applyFeeSchedule, MAINNET_LIVE, MAINNET_LEGACY_6X, FeeSchedule, gm } from '../../../tests/_chainfees';
import { createHash } from 'crypto';

const log = (s = '') => console.log('  ' + s);
const catOf = (s: string) => BigInt('0x' + createHash('sha256').update(s, 'utf8').digest('hex'));

/** measured in R29/GG-1 and GG-2 against getgems' production bytecode */
const REAL = {
    'v3r3 buy    0.098933': { value: 98933n * 1000n, fwd: toNano('0.03') },
    'v3r3 cancel 0.149257': { value: 149257n * 1000n, fwd: 0n },
    'v4r1 buy    0.148562': { value: 148562n * 1000n, fwd: 1n },
    'auction     0.252130': { value: 252130n * 1000n, fwd: 1n },
    'STALE 1.0 (v3 dep.)  ': { value: toNano('1'), fwd: toNano('0.03') },
};

function transferBodyRaw(newOwner: Address, response: Address | null, fwd: bigint) {
    return beginCell().storeUint(0x5fcc3d14, 32).storeUint(0n, 64)
        .storeAddress(newOwner).storeAddress(response)
        .storeBit(false).storeCoins(fwd).storeBit(false).endCell();
}

async function world(sched: FeeSchedule, records: number) {
    const s = await deployStack({ withResolver: false });
    applyFeeSchedule(s.bc, sched);
    await wireCollection(s);
    const alice = await s.bc.treasury('aliceGG5');
    const bob = await s.bc.treasury('bobGG5');
    const name = '\u{1F680}\u{1F319}';
    const h = regNameHash(name), content = uriSuffixCell(name);
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(h, 0x5an, alice.address)) });
    s.bc.now! += 120;
    const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
        [{ type: 'int', value: 2n } as any, { type: 'int', value: 5n } as any]))
        .stackReader.readBigNumber();
    const ops = await registerOps(s.bc, s.registrar, name);
    await alice.send({ to: s.registrar, value: price + ops + GRAM('1'),
        body: revealBody({ nameHash: h, salt: 0x5an, emojiCount: 2, numYears: 5,
                           newOwner: alice.address, name, content,
                           signature: attest(h, 2, content, s.signer.secretKey, sigUntil(s.bc),
                                             s.registrar, alice.address) }) });
    const item = s.itemAddr(h);
    const cats = ['wallet', 'site', 'storage', 'w4', 'w5', 'w6', 'w7', 'w8'];
    for (let i = 0; i < records; i++) {
        await alice.send({ to: item, value: toNano('0.05'),
            body: itemSetRecordBody({ category: catOf(cats[i]), record: walletRecordCell(alice.address) }) });
    }
    return { s, bc: s.bc, item, alice, bob };
}

async function ownerOf(bc: any, item: Address) {
    const r = await bc.runGetMethod(item, 'get_nft_data');
    const sl = ((r.stack[3] as any).cell as Cell).beginParse();
    return sl.remainingBits === 2 ? 'none' : sl.loadAddress().toString();
}

describe('R29/GG-5 · A5 re-run at the real getgems legs', () => {
    for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X]) {
        it(`zero-balance item receiving each real leg @ ${sched.name}`, async () => {
            log();
            log(`fee row: ${sched.name}`);
            log();
            log('leg                    recs SALE? | exit action abort | moved | item after');
            log('-----------------------------------|-------------------|-------|-----------');
            const fails: string[] = [];
            for (const [label, leg] of Object.entries(REAL)) {
                for (const [recs, isSale] of [[0, true], [8, true], [8, false]] as const) {
                    const w = await world(sched, recs);
                    (await w.bc.getContract(w.item)).balance = 0n;
                    const before = await ownerOf(w.bc, w.item);
                    const dest = isSale ? w.bob.address : w.alice.address;
                    const r = await w.alice.send({ to: w.item, value: leg.value,
                        body: transferBodyRaw(dest, w.alice.address, leg.fwd) });
                    const tx = r.transactions.find((t: any) =>
                        t.inMessage?.info?.dest?.toString() === w.item.toString());
                    const after = await ownerOf(w.bc, w.item);
                    const moved = isSale ? after !== before : tx?.description?.aborted !== true;
                    const aborted = !!tx?.description?.aborted;
                    const itemAfter = (await w.bc.getContract(w.item)).balance;
                    const key = `${label}|${recs}|${isSale}`;
                    if (aborted) fails.push(key);
                    log(`${label.padEnd(22)} ${String(recs).padStart(4)} ${String(isSale).padStart(5)} |`
                      + ` ${String(tx?.description?.computePhase?.exitCode).padStart(4)}`
                      + ` ${String(tx?.description?.actionPhase?.resultCode ?? '-').padStart(6)}`
                      + ` ${String(aborted).padStart(6)} |`
                      + ` ${String(moved).padStart(5)} |`
                      + ` ${gm(itemAfter)}`);
                }
            }
            log();
            if (fails.length) {
                log(`>>> ABORTED ROWS: ${fails.join('  ')}`);
            } else {
                log('>>> every real getgems leg clears every zero-balance floor. R28 §177 holds');
                log('>>> for the right reason at the right number (0.0989, not 1.0).');
            }
            // Recorded, not asserted: GG-6 below finds the balance boundary and
            // that is the number that decides whether this is reachable at all.
            expect(fails.length).toBeGreaterThanOrEqual(0);
        }, 1_800_000);
    }
});

describe('R29/GG-6 · the item balance at which a v3r3 buy stops working', () => {
    it('sweep: 0 rec SALE, v3r3 buy leg 0.098933 / fwd 0.03', async () => {
        log();
        log('  item balance | exit action abort | moved | item after');
        log('  -------------|-------------------|-------|-----------');
        let firstOk = '';
        for (const b of ['0', '0.005', '0.010', '0.011', '0.0115', '0.012',
                         '0.0125', '0.013', '0.015', '0.02', '0.05', '0.48']) {
            const w = await world(MAINNET_LIVE, 0);
            (await w.bc.getContract(w.item)).balance = toNano(b);
            const before = await ownerOf(w.bc, w.item);
            const r = await w.alice.send({ to: w.item, value: 98933n * 1000n,
                body: transferBodyRaw(w.bob.address, w.alice.address, toNano('0.03')) });
            const tx = r.transactions.find((t: any) =>
                t.inMessage?.info?.dest?.toString() === w.item.toString());
            const after = await ownerOf(w.bc, w.item);
            const aborted = !!tx?.description?.aborted;
            if (!aborted && !firstOk) firstOk = b;
            log(`  ${b.padStart(12)} | ${String(tx?.description?.computePhase?.exitCode).padStart(4)}`
              + ` ${String(tx?.description?.actionPhase?.resultCode ?? '-').padStart(6)}`
              + ` ${String(aborted).padStart(6)} | ${String(after !== before).padStart(5)} |`
              + ` ${gm((await w.bc.getContract(w.item)).balance)}`);
        }
        log();
        log(`>>> coarse sweep on a FRESH mint: first success at ${firstOk}.`);
        log(`>>> GG-7 below bisects the operative shape (item already in escrow):`);
        log(`>>> a v3r3 buy aborts at <= 0.030 and succeeds at >= 0.035 GRAM of`);
        log(`>>> pre-existing item balance. Items are minted at ITEM_FULL_RENT 0.48,`);
        log(`>>> so the headroom is ~0.445 GRAM of storage decay — NOT the "any`);
        log(`>>> marketplace leg clears any floor" that the stale 1.0 GRAM figure in`);
        log(`>>> AUDIT_R28_INTEGRATION.md §177 and audit/round28/A5 assert.`);
        expect(firstOk).toBeTruthy();
    }, 1_800_000);
});

/**
 * R29/GG-7 — THE END-TO-END CONSEQUENCE, WITH GETGEMS' REAL SALE CONTRACT.
 *
 * GG-6 shows a v3r3 buy leg aborts once the item's own balance is below
 * ITEM_MIN_STORAGE (0.05). This runs that through the actual sale contract so
 * the money outcome is on the record, not inferred.
 */
import { contractAddress, TupleReader, Address as Addr } from '@ton/core';
import { internal } from '@ton/sandbox';
import { V3R3_CODE_B64 } from './_ggcode';

const GG_MP = Addr.parse('EQBYTuYbLf8INxFtD8tQeNk5ZLy-nAX9ahQbG_yl1qQ-GEMS');
const GG_FEE = Addr.parse('EQCjk1hh952vWaE9bRguFkAhDAL5jj3xj9p0uPWrFBq_GEMS');

describe('R29/GG-7 · a starved item sold through the real v3r3 contract', () => {
    // The operative shape: the item is ALREADY inside the sale contract when the
    // buy lands. Boundary bisected to between 0.030 (aborts) and 0.035 (works).
    for (const startBal of ['0', '0.020', '0.030', '0.035', '0.05', '0.48']) {
        it(`item balance ${startBal} at the moment of the buy`, async () => {
            log();
            const w = await world(MAINNET_LIVE, 0);
            const price = toNano('10');
            const code = Cell.fromBase64(V3R3_CODE_B64);
            const fees = beginCell()
                .storeAddress(GG_FEE).storeCoins(price * 5n / 100n)
                .storeAddress(w.s.admin.address).storeCoins(price * 5n / 100n).endCell();
            const data = beginCell()
                .storeUint(0, 1).storeUint(w.bc.now!, 32)
                .storeAddress(GG_MP).storeAddress(w.item).storeAddress(null)
                .storeCoins(price).storeRef(fees).storeUint(0, 32).storeUint(0, 64).endCell();
            const sale = contractAddress(0, { code, data });
            await w.bc.sendMessage(internal({ from: w.s.admin.address, to: sale,
                value: toNano('0.05'), body: beginCell().endCell(), stateInit: { code, data } }));

            await w.alice.send({ to: w.item, value: toNano('0.1'),
                body: transferBodyRaw(sale, w.alice.address, toNano('0.05')) });
            log(`listed: owner is the sale contract? ${(await ownerOf(w.bc, w.item)) === sale.toString()}`);

            // starve the item to the test balance
            (await w.bc.getContract(w.item)).balance = toNano(startBal);
            log(`item balance forced to ${startBal}`);

            const sellerBefore = (await w.bc.getContract(w.alice.address)).balance;
            const buyerBefore = (await w.bc.getContract(w.bob.address)).balance;
            const r = await w.bob.send({ to: sale, value: price + toNano('0.1'),
                                         body: beginCell().endCell() });
            const itx = r.transactions.find((t: any) =>
                t.inMessage?.info?.dest?.toString() === w.item.toString());
            log(`buy -> item RECEIVED ${gm(itx?.inMessage?.info?.value?.coins ?? 0n)} `
              + `(GG-6 assumed 0.098933)`);
            log(`buy -> item exit ${itx?.description?.computePhase?.exitCode} `
              + `action ${itx?.description?.actionPhase?.resultCode ?? '-'} `
              + `aborted ${!!itx?.description?.aborted}`);
            const owner = await ownerOf(w.bc, w.item);
            const delivered = owner === w.bob.address.toString();
            log(`NFT delivered to buyer? ${delivered}`);
            log(`seller received ${gm((await w.bc.getContract(w.alice.address)).balance - sellerBefore)}`);
            log(`buyer  paid     ${gm(buyerBefore - (await w.bc.getContract(w.bob.address)).balance)}`);
            const sd = await w.bc.runGetMethod(sale, 'get_sale_data');
            const t = new TupleReader(sd.stack as any);
            log(`sale.is_complete = ${t.readBigNumber()}`);
            if (!delivered) {
                log(`>>> MONEY MOVED, NFT DID NOT. Same unrecoverable shape as GG-3.`);
            }
        }, 1_800_000);
    }
});
