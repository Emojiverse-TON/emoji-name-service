/**
 * R27/NFT-17 — RE-MEASURE THE RENT RATE THE YEARS FIGURE RESTS ON.
 *
 * NFT-15 converts a balance boundary into years using the rate quoted in
 * emoji_nft_item.tolk's R22-1/R25 block. That block has gone stale three times
 * (R20 under R21, R21 under R23, R23 under R25), so the cells/bits are taken
 * off THIS build rather than off the comment.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { build19, C19, CAT_WALLET } from '../../round19/conformance/_c19';
import { changeDnsRecord, MYTONWALLET } from '../../round20/wallets/_w20';
import { applyFeeSchedule, MAINNET_LIVE } from '../../../tests/_chainfees';

const log = (s = '') => console.log('  ' + s);

/** TON storage weight -> GRAM per year. */
function rentPerYear(cells: number, bits: number, cellPrice: number, bitPrice: number) {
    const units = cells * cellPrice + bits * bitPrice;
    return units * 31_536_000 / 65_536 / 1e9;
}

describe('R27/NFT-17 · the item account, measured', () => {
    it('cells/bits of a bare item and of an 8-record item on THIS build', async () => {
        const k = await build19();
        applyFeeSchedule(k.bc, MAINNET_LIVE);
        const st = k.states.permanent;                    // alice's, live, 0 records
        const stats = async (a: Address) => {
            const acc: any = (await k.bc.getContract(a)).account;
            const s = acc?.account?.storageStats?.used;
            return { cells: Number(s?.cells ?? 0), bits: Number(s?.bits ?? 0) };
        };
        const bare = await stats(st.addr);
        log();
        log(`bare issued item : ${bare.cells} cells / ${bare.bits} bits`);
        // fill all eight categories with the biggest record the contract accepts
        // DISTINCT per record — identical trees are deduplicated in the account's
        // cell storage and would understate the footprint by ~4x.
        const big = (seed: number) => {
            const leaf = (n: number) => {
                const b = beginCell();
                for (let i = 0; i < 127; i++) b.storeUint((seed * 251 + n * 31 + i) & 0xff, 8);
                return b;
            };
            const l3 = leaf(3).endCell();
            const l2 = leaf(2).storeRef(l3).endCell();
            const l1 = leaf(1).storeRef(l2).endCell();
            return leaf(0).storeRef(l1).endCell();          // 4 cells / 4064 bits
        };
        for (let i = 0; i < 8; i++) {
            // spread keys: sha256 category IDs share no prefix, which is the
            // dict shape R22-1 measured (1,826 bits more than sequential keys)
            const cat = (CAT_WALLET * BigInt(i * 2 + 1)) % (1n << 256n);
            const r = await k.alice.send({ to: st.addr, value: MYTONWALLET.changeDns,
                body: changeDnsRecord(cat, big(i + 1)) });
            const ex = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(st.addr))
                ?.description?.computePhase?.exitCode;
            if (ex !== 0) log(`  record ${i + 1} rejected exit ${ex}`);
        }
        // force one more transaction so the storage phase recomputes the stats
        await k.stranger.send({ to: st.addr, value: toNano('0.01'), body: beginCell().endCell() });
        const full = await stats(st.addr);
        const rc = Number(((await k.bc.runGetMethod(st.addr, 'get_records')).stack[0] as any).value);
        log(`8-record item    : ${full.cells} cells / ${full.bits} bits   (recordCount ${rc})`);
        log();
        log('rent, both published param-18 rows:');
        for (const [row, cp, bp] of [['pessimistic (cell 500 / bit 1)', 500, 1],
                                     ['live        (cell 85.5 / bit 0.171)', 85.5, 0.171]] as [string, number, number][]) {
            const rb = rentPerYear(bare.cells, bare.bits, cp, bp);
            const rf = rentPerYear(full.cells, full.bits, cp, bp);
            log(`  ${row}`);
            log(`     bare  ${rb.toFixed(9)} GRAM/yr   0.48 -> 0.035215 in ${((0.48 - 0.035215) / rb).toFixed(2)} y`);
            log(`     full  ${rf.toFixed(9)} GRAM/yr   0.48 -> 0.035215 in ${((0.48 - 0.035215) / rf).toFixed(2)} y`);
            log(`           freeze horizon (bal+0.1)/rate: bare ${((0.48 + 0.1) / rb).toFixed(2)} y, `
              + `full ${((0.48 + 0.1) / rf).toFixed(2)} y`);
        }
        expect(rc).toBeGreaterThan(0);
    }, 900_000);
});
