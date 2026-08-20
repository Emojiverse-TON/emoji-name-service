// R25 independent verification of the launch-critical numbers, read off the built contract.
import { describe, it, expect } from 'vitest';
import { toNano, Address } from '@ton/core';
import { rig } from './_a';

const G = (n: bigint) => (Number(n) / 1e9).toFixed(9);

describe('R25-V — launch numbers, straight from the getters', () => {
  it('registerOpsBudget vs the FRONTEND_TOUCHPOINTS formula', async () => {
    const r = await rig();
    const rows: string[] = [];
    for (const b of [0, 8, 16, 28, 56, 100, 110, 111]) {
      const res = await r.bc.runGetMethod(r.reg, 'registerOpsBudget', [{ type: 'int', value: BigInt(b) }]);
      const got = res.stackReader.readBigNumber();
      const doc = 0.118 + 0.002 * b;
      rows.push(`  bytes=${String(b).padStart(3)}  contract=${G(got)}   doc-formula=${doc.toFixed(9)}   ratio=${b===111?'n/a':(Number(got)/1e9/doc).toFixed(2)+'x'}`);
    }
    console.log('\nREGISTER OPS BUDGET (0 resolvers, collection wired = false)\n' + rows.join('\n'));
  });

  it('prices, renewals and the REAL admin floor (ERR_PRICE_BELOW_RENEWAL)', async () => {
    const r = await rig();
    const p = await r.bc.runGetMethod(r.reg, 'firstYearPrices', []);
    const s = p.stackReader;
    const fy = [s.readBigNumber(), s.readBigNumber(), s.readBigNumber(), s.readBigNumber(), s.readBigNumber()];
    console.log('\nFIRST-YEAR PRICES (tiers 2,3,4,5,6/7):');
    fy.forEach((v, i) => console.log(`  tier ${[2,3,4,5,'6/7'][i]}  ${G(v)} GRAM`));
    for (const [count, years] of [[2,1],[2,5],[4,5],[6,1],[7,10],[1,1]] as const) {
      const q = await r.bc.runGetMethod(r.reg, 'priceRegister',
        [{ type: 'int', value: BigInt(count) }, { type: 'int', value: BigInt(years) }]);
      console.log(`  priceRegister(count=${count}, years=${years}) = ${G(q.stackReader.readBigNumber())}`);
    }
    const perm = await r.bc.runGetMethod(r.reg, 'permanentPrice', []);
    console.log(`  permanentPrice() = ${G(perm.stackReader.readBigNumber())}`);
  });

  it('stateBudget shape on a fresh registrar', async () => {
    const r = await rig();
    const b = await r.bc.runGetMethod(r.reg, 'stateBudget', []);
    const s = b.stackReader;
    console.log(`\nstateBudget(): used=${s.readBigNumber()} ceiling=${s.readBigNumber()} hardWall=${s.readBigNumber()} names=${s.readBigNumber()} commitments=${s.readBigNumber()} lots=${s.readBigNumber()}`);
  });
});
