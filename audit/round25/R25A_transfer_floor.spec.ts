// R25-A3 — the cost of raising `ITEM_MIN_STORAGE` falls on the MAINSTREAM path,
// years after launch, and it was not in R25-3's option space.
//
// `ITEM_MIN_STORAGE` has TWO consumers and the item's own comment says they are
// deliberately the same expression:
//
//   item:987   assert getOriginalBalance() >= ITEM_MIN_STORAGE + newCount * RECORD_RENT_RESERVE
//   item:1619  rentFloor = ITEM_MIN_STORAGE + keptRecords * RECORD_RENT_RESERVE
//              keep = clamp(held, rentFloor, ITEM_FULL_RENT)
//              reserveGramsOnBalance(keep, EXACT_AMOUNT | BOUNCE_ON_ACTION_FAIL)
//
// The second one is a RAWRESERVE, so raising the floor above what an item holds
// does not refuse the transfer — it makes the ACTION PHASE fail. And an item's
// balance falls on its own: `ITEM_FULL_RENT` is sized so that a maximal item is
// nearly spent at the end of a 10-year term. That is by design. It also means
// every mainstream item crosses 0.116 from above, inside its own paid term.
//
// So this file asks the question the finding did not: what does a raised floor
// do to a NORMAL item late in its life, at the value a real wallet attaches to
// an NFT transfer?
import { describe, it, expect } from 'vitest';
import { beginCell, Cell } from '@ton/core';
import { stackV } from './_stackv';
import { variant } from './_variant';
import { register, GRAM, exitOrRefusal, balanceOf, g, conformantTransfer } from '../round18/item/_r18';
import { itemSetRecordBody } from '../../wrappers/EmojiNft';
import { accountState, rentPerYear, readGasParam } from '../round17/gas/_g17';

const MAX_CATEGORIES = 8;
const PESSIMISTIC = { bit: 1n, cell: 500n };
const NAME_A = '\u{1F680}\u{1F319}';
const SPREAD = [...Array(MAX_CATEGORIES)].map((_, i) => (BigInt(i) << 253n) | 1n);
function maxRecordChain(seed: number): Cell {
    let c = beginCell().storeUint(seed, 1023).endCell();
    for (let i = 0; i < 3; i++) c = beginCell().storeUint(seed * 4 + i + 1, 1023).storeRef(c).endCell();
    return c;
}

const raisedItem = () => variant('emoji_nft_item', [
    { from: 'const ITEM_MIN_STORAGE = 50000000;', to: 'const ITEM_MIN_STORAGE = 116000000;' },
    { from: 'const RECORD_RENT_RESERVE = 35000000;', to: 'const RECORD_RENT_RESERVE = 36000000;' },
]);

/**
 * A NORMAL item — bought through the front door, funded with ITEM_FULL_RENT,
 * holding its full 8-record allowance — whose balance has been drained by
 * storage rent to `left`. The drain is applied directly rather than simulated by
 * advancing the clock so the number is exact and the sandbox's cheap param-18
 * row cannot flatter it; the DRAIN ITSELF is not in question (ITEM_FULL_RENT is
 * sized to be nearly spent at the end of a ten-year term — that is R22-1's own
 * 11.687 y FREEZE horizon, i.e. 0.48 + freeze_due, consumed). R30-C1: the DRY
 * horizon on the current build is 9.47 y, so on a param-18 revert the balance is
 * not merely 'nearly spent' at the end of the term — it is gone before the end of
 * it, which is precisely the state this function constructs.
 */
async function drainedNormalItem(itemCode: Cell | undefined, left: bigint) {
    const s = await stackV({ itemCode });
    const alice = await s.bc.treasury('r25a3');
    const { item } = await register(s as any, NAME_A, 2, alice, 5);
    for (let i = 0; i < MAX_CATEGORIES; i++) {
        const r = await alice.send({ to: item, value: GRAM('0.015'),
            body: itemSetRecordBody({ category: SPREAD[i], record: maxRecordChain(i + 1) }) });
        expect(exitOrRefusal(r, item)).toBe(0);
    }
    const st = await accountState(s.bc, item);
    const perYear = rentPerYear(st.cells, st.bits, PESSIMISTIC);
    const c = await s.bc.getContract(item);
    const before = c.balance;
    c.balance = left;
    return { s, alice, item, perYear, before, st };
}

describe('R25-A3 — a raised ITEM_MIN_STORAGE is a raised TRANSFER floor', () => {
    it('the drain is real: how long a normal 8-record item takes to fall under 0.116', async () => {
        const s = await stackV();
        const alice = await s.bc.treasury('r25a3b');
        const { item } = await register(s as any, NAME_A, 2, alice, 5);
        const bare = await accountState(s.bc, item);
        for (let i = 0; i < MAX_CATEGORIES; i++)
            await alice.send({ to: item, value: GRAM('0.015'),
                body: itemSetRecordBody({ category: SPREAD[i], record: maxRecordChain(i + 1) }) });
        const full = await accountState(s.bc, item);
        const rentBare = rentPerYear(bare.cells, bare.bits, PESSIMISTIC);
        const rentFull = rentPerYear(full.cells, full.bits, PESSIMISTIC);
        console.log(`\n  pessimistic param-18 row, the row every rent constant is sized against`);
        console.log(`    bare issued item   ${bare.cells} cells / ${bare.bits} bits  -> ${g(rentBare)}/yr`);
        console.log(`    8 maximal records  ${full.cells} cells / ${full.bits} bits  -> ${g(rentFull)}/yr`);
        console.log(`\n  an item funded at ITEM_FULL_RENT = 0.48 falls past a raised 0.116 floor after:`);
        console.log(`    0 records : ${(Number(GRAM('0.48') - GRAM('0.116')) / Number(rentBare)).toFixed(2)} y`);
        console.log(`    8 records : ${(Number(GRAM('0.48') - GRAM('0.116')) / Number(rentFull)).toFixed(2)} y`
            + `   <-- INSIDE a 10 y term, on a name nobody did anything wrong with`);
        expect(Number(GRAM('0.48') - GRAM('0.116')) / Number(rentFull)).toBeLessThan(10);
    }, 900_000);

    it('SHIPPED vs RAISED: selling that item at a wallet\'s standard NFT transfer value', async () => {
        const raised = (await raisedItem()).code;
        for (const [build, code] of [['SHIPPED', undefined], ['RAISED ', raised]] as [string, Cell | undefined][]) {
            for (const left of [GRAM('0.10'), GRAM('0.05')]) {
                for (const send of [GRAM('0.05'), GRAM('0.1')]) {
                    const { s, alice, item } = await drainedNormalItem(code, left);
                    const bob = await s.bc.treasury('r25a3-bob');
                    const r = await alice.send({ to: item, value: send,
                        body: conformantTransfer(bob.address, alice.address) });
                    const rd = (await s.bc.runGetMethod(item, 'get_nft_data', [])).stackReader;
                    rd.readBoolean(); rd.readBigNumber(); rd.readAddressOpt();
                    const owner = rd.readAddressOpt();
                    const moved = owner?.equals(bob.address) ?? false;
                    const tx = r.transactions.find((t: any) =>
                        t.inMessage?.info?.dest?.toString?.() === item.toString());
                    const cp: any = tx?.description?.computePhase;
                    const ap: any = tx?.description?.actionPhase;
                    console.log(`  ${build} item at ${g(left)}, transfer carrying ${g(send)}`
                        + ` -> compute exit ${cp?.exitCode}, action ${ap ? `code ${ap.resultCode} success=${ap.success}` : 'none'}`
                        + `, aborted=${(tx?.description as any)?.aborted}, owner ${moved ? 'MOVED' : 'UNCHANGED'}`);
                }
            }
            console.log('');
        }
    }, 900_000);
});
