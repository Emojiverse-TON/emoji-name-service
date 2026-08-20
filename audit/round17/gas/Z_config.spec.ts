// Ground truth: what the yardstick actually is on this build's sandbox.
import { describe, it } from 'vitest';
import { Blockchain } from '@ton/sandbox';
import { readParam18, readGasParam, readSizeLimits, legacyFees, g } from './_g17';

describe('R17-Z config ground truth', () => {
  it('prints param 18 / 20 / 21 / 43 before and after the mainnet patch', async () => {
    const bc = await Blockchain.create();
    console.log('--- sandbox default ---');
    for (const r of readParam18(bc)) console.log(`  p18 utime_since=${r.utimeSince} bit=${r.bitPricePs} cell=${r.cellPricePs} mc_bit=${r.mcBitPricePs} mc_cell=${r.mcCellPricePs}`);
    for (const id of [20, 21] as const) {
      const p = readGasParam(bc, id);
      console.log(`  p${id} gas_price=${p.gasPrice} (${Number(p.gasPrice) / 65536} nanoton/gas) gas_limit=${p.gasLimit} gas_credit=${p.gasCredit} block_gas_limit=${p.blockGasLimit} freeze_due=${p.freezeDueLimit} delete_due=${p.deleteDueLimit} flat=${JSON.stringify(p.flat, (k,v)=>typeof v==='bigint'?v.toString():v)}`);
    }
    console.log('  p43', JSON.stringify(readSizeLimits(bc)));
    legacyFees(bc);
    console.log('--- after legacyFees() ---');
    const p21 = readGasParam(bc, 21);
    console.log(`  p21 gas_price=${p21.gasPrice} (${Number(p21.gasPrice) / 65536} nanoton/gas) gas_limit=${p21.gasLimit} freeze_due=${g(p21.freezeDueLimit)} delete_due=${g(p21.deleteDueLimit)}`);
  });
});
