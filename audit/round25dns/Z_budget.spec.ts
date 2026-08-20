import { describe, it, expect } from 'vitest';
import { deployStack, GRAM, Stack, wireCollection } from '../../tests/_fixture';
import { fromNano } from '@ton/core';

describe('FRONTEND_TOUCHPOINTS §2 funding formula vs the contract', () => {
  it('registerOpsBudget on the current build', async () => {
    const s: Stack = await deployStack({ withCollection: true }) as any;
    await wireCollection(s as any);
    for (const bytes of [8, 16, 110]) {
      const r = await s.bc.runGetMethod(s.registrar, 'registerOpsBudget',
        [{ type: 'int', value: BigInt(bytes) } as any]);
      const v = r.stackReader.readBigNumber();
      const doc = 0.118 + 0.002 * bytes;
      console.log(`  nameBytes=${String(bytes).padStart(3)}  contract=${fromNano(v)}  doc(§2)=${doc.toFixed(3)}  ratio=${(Number(fromNano(v))/doc).toFixed(2)}x`);
    }
    const rc = await s.bc.runGetMethod(s.registrar, 'resolverCount', []);
    console.log('  resolverCount =', rc.stackReader.readNumber());
    expect(true).toBe(true);
  });
});
