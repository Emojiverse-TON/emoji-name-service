// =============================================================================
// R27-E · HOLDING. Can a name still be SOLD after it has been held for years,
//         and does an item held in escrow stay solvent?
// =============================================================================
//
// The R25-3 note in emoji_nft_item.tolk says out loud that `AskTransfer`'s
// reserve "is one raise away from bricking sales on the mainstream path":
//
//     keep = clamp(balance - msgValue, rentFloor, ITEM_FULL_RENT)
//     RESERVE_MODE_EXACT_AMOUNT | RESERVE_MODE_BOUNCE_ON_ACTION_FAIL
//
// whenever `held < rentFloor` the difference has to come out of THIS MESSAGE'S
// value. That is exactly the shape a long hold produces, so it is measured here
// at the values the real wallets attach.
import { describe, it, expect } from 'vitest';
import { Address } from '@ton/core';
import {
    rig, Rig, register, ownership, getInt, getStack, verdict, backTo, allOuts,
    tkTransfer, ggCancelTransfer, ggBuyTransfer, TONKEEPER, MYTONWALLET, GETGEMS,
    GRAM, YEAR, GRACE, g, log, transferBody, itemSetRecordBody, CATEGORY_WALLET,
    walletRecordCell, renewV2Body, rejectionReason, readNftData,
} from './_t27';
import { MAINNET_LIVE, MAINNET_LEGACY_6X } from '../../../tests/_chainfees';

const NAME = '\u{1F680}\u{1F319}';
const UNITS = 2;
const D = 86400;

/** MAX_YEARS is 5 per call; renew once more to reach the 10-year MAX_TOTAL_TERM. */
async function maxTerm(R: Rig, nameHash: bigint) {
    const price = await getInt(R.bc, R.registrar, 'priceRenew', [BigInt(UNITS), 5n]);
    const res = await R.alice.send({ to: R.registrar, value: price + GRAM('0.5'),
        body: renewV2Body({ nameHash, numYears: 5 }) });
    if (rejectionReason(res, R.alice.address) !== null)
        throw new Error(`maxTerm refused ${rejectionReason(res, R.alice.address)}`);
}

describe('R27-E · a name held for years, then sold', () => {
    // -----------------------------------------------------------------------
    it('E1 · the item\'s balance over a ten-year hold, and whether it can still be transferred', async () => {
        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X]) {
            const R = await rig({ sched });
            const r = await register(R, { name: NAME, units: UNITS, years: 5 });
            await maxTerm(R, r.nameHash);              // MAX_YEARS is 5; renew to the 10y cap
            const price = await getInt(R.bc, R.registrar, 'priceRenew', [BigInt(UNITS), 1n]);
            log('');
            log(`${sched.name}  (10-year term, item funded at mint)`);
            log('  years held   item balance     transfer @0.05 (Tonkeeper)   @0.1 (MTW)   @1.0 (GetGems)');
            const base = R.bc.snapshot();
            const t0 = R.bc.now!;
            for (const years of [0, 1, 3, 5, 8, 10]) {
                await R.bc.loadFrom(base);
                R.bc.now = t0 + years * YEAR;
                // poke the item so accrued storage is actually collected
                await R.carol.send({ to: r.item, value: GRAM('0.01'),
                    body: (await import('../../../wrappers/EmojiNft')).getStaticDataBody() });
                const bal = (await R.bc.getContract(r.item)).balance;
                const mid = R.bc.snapshot();
                const cells: string[] = [];
                for (const v of [TONKEEPER.transfer, MYTONWALLET.transfer, GETGEMS.saleLeg]) {
                    await R.bc.loadFrom(mid);
                    const res = await R.alice.send({ to: r.item, value: v,
                        body: transferBody({ newOwner: R.bob.address, responseDestination: R.alice.address }) });
                    const vd = verdict(res, r.item);
                    const own = await ownership(R, r.nameHash, r.item);
                    const ok = vd.exit === 0 && !vd.aborted && own.itemOwner!.equals(R.bob.address);
                    cells.push(ok ? 'OK        '
                        : `exit ${vd.exit} act ${vd.action ?? '-'} `);
                    expect(own.agree).toBe(true);       // never diverge, pass or fail
                }
                log(`  ${String(years).padStart(2)}          ${g(bal)}   ${cells.join('  ')}`);
                await R.bc.loadFrom(base);
            }
        }
    }, 1_200_000);

    // -----------------------------------------------------------------------
    it('E2 · the same hold WITH the full 8 records, which raises the reserve floor', async () => {
        const R = await rig();
        const r = await register(R, { name: NAME, units: UNITS, years: 5 });
        await maxTerm(R, r.nameHash);
        // fill every category the item allows
        const CATS = Array.from({ length: 8 }, (_, i) => CATEGORY_WALLET + BigInt(i) * 7919n);
        let written = 0;
        for (const c of CATS) {
            const res = await R.alice.send({ to: r.item, value: GRAM('0.05'),
                body: itemSetRecordBody({ category: c, record: walletRecordCell(R.alice.address) }) });
            if (verdict(res, r.item).exit === 0) written++;
        }
        const recs = await getStack(R.bc, r.item, 'get_records');
        log(`records written: ${written}, get_records().count = ${recs.readNumber()}`);
        const t0 = R.bc.now!;
        const base = R.bc.snapshot();
        log('  years held   item balance     self-transfer @0.05   sale @0.05   sale @1.0');
        for (const years of [0, 3, 7, 10]) {
            await R.bc.loadFrom(base);
            R.bc.now = t0 + years * YEAR;
            await R.carol.send({ to: r.item, value: GRAM('0.01'),
                body: (await import('../../../wrappers/EmojiNft')).getStaticDataBody() });
            const bal = (await R.bc.getContract(r.item)).balance;
            const mid = R.bc.snapshot();
            const cells: string[] = [];
            for (const [to, v] of [[R.alice.address, TONKEEPER.transfer],
                                   [R.bob.address, TONKEEPER.transfer],
                                   [R.bob.address, GETGEMS.saleLeg]] as [Address, bigint][]) {
                await R.bc.loadFrom(mid);
                const res = await R.alice.send({ to: r.item, value: v,
                    body: transferBody({ newOwner: to, responseDestination: R.alice.address }) });
                const vd = verdict(res, r.item);
                cells.push(vd.exit === 0 && !vd.aborted ? 'OK           '
                    : `exit ${vd.exit} act ${vd.action ?? '-'}  `);
            }
            log(`  ${String(years).padStart(2)}          ${g(bal)}   ${cells.join(' ')}`);
            await R.bc.loadFrom(base);
        }
        log('');
        log('  (a SELF-transfer keeps all 8 records, so its reserve floor is');
        log('   ITEM_MIN_STORAGE + 8 * RECORD_RENT_RESERVE = 0.05 + 0.28 = 0.33 —');
        log('   the R25-3 shape. A SALE wipes them, so its floor is 0.05.)');
    }, 1_200_000);

    // -----------------------------------------------------------------------
    it('E3 · an item parked in a marketplace escrow for a year — does it stay readable and sellable?', async () => {
        const R = await rig();
        const r = await register(R, { name: NAME, units: UNITS, years: 3 });
        await R.alice.send({ to: r.item, value: TONKEEPER.transfer, body: ggCancelTransfer(R.sale.address) });
        const t0 = R.bc.now!;
        log('');
        log('  months listed   item balance    get_nft_data   release @1.0 GRAM');
        const base = R.bc.snapshot();
        for (const months of [0, 3, 6, 12, 24]) {
            await R.bc.loadFrom(base);
            R.bc.now = t0 + months * 30 * D;
            await R.carol.send({ to: r.item, value: GRAM('0.01'),
                body: (await import('../../../wrappers/EmojiNft')).getStaticDataBody() });
            const bal = (await R.bc.getContract(r.item)).balance;
            let readable = 'ok';
            try { readNftData(await getStack(R.bc, r.item, 'get_nft_data')); }
            catch (e: any) { readable = 'THROWS'; }
            const res = await R.sale.send({ to: r.item, value: GETGEMS.saleLeg,
                body: ggBuyTransfer(R.bob.address) });
            const own = await ownership(R, r.nameHash, r.item);
            log(`  ${String(months).padStart(2)}              ${g(bal)}   ${readable.padEnd(12)}   `
                + `exit ${verdict(res, r.item).exit}  owner=${own.itemOwner!.equals(R.bob.address) ? 'bob' : 'sale'}  agree ${own.agree}`);
        }
        await R.bc.loadFrom(base);
    }, 1_200_000);
});
