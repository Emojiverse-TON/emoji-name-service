import { describe, it } from 'vitest';
import { beginCell, Cell } from '@ton/core';
import { deployStack, GRAM, item, register, wire, balOf, exitOf, itemRecords } from './_h';
import { legacyFees } from './_mainnet';
import { transferBody, resyncOwnerBody, itemSetRecordBody, getStaticDataBody } from '../../../wrappers/EmojiNft';
import { walletRecordCell } from '../../../wrappers/EmojiResolverV2';

const POOL = [0x1F98A,0x1F41B,0x1F408,0x1F369,0x1F984,0x1F340,0x1F3E0,0x1F955,
              0x1F9C1,0x1F3AF,0x1F4E6,0x1F511,0x1F501,0x1F4DD,0x1F9F9,0x1F31E,
              0x1F30A,0x1F30B,0x1F6E1,0x1F31F,0x1F600,0x1F601,0x1F602,0x1F603];
let ptr = 0;
const nextName = () => { const c = POOL[ptr++ % POOL.length]; return String.fromCodePoint(c, c); };
function wide(leaves: number): { root: Cell; cells: number } {
  let idx = 0; let level: Cell[] = [];
  for (let i = 0; i < leaves; i++) level.push(beginCell().storeUint(idx++, 32).endCell());
  let total = level.length;
  while (level.length > 1) {
    const next: Cell[] = [];
    for (let i = 0; i < level.length; i += 4) {
      const b = beginCell().storeUint(idx++, 32);
      for (const c of level.slice(i, i + 4)) b.storeRef(c);
      next.push(b.endCell());
    }
    total += next.length; level = next;
  }
  return { root: level[0], cells: total };
}
const aborted = (res: any, addr: any) => {
  for (const t of res.transactions) if (t.inMessage?.info?.dest?.toString() === addr.toString())
    return !!(t.description as any)?.aborted;
  return null;
};
/** fill the item with 8 max-size records */
async function loadItem(s: any, who: any, h: bigint) {
  const big = (i: number) => {
    const leaf = () => beginCell().storeUint(i, 8).storeUint(0n, 1000).endCell();
    return beginCell().storeUint(i, 8).storeUint(0n, 1000).storeRef(leaf()).storeRef(beginCell().storeUint(i+1,8).storeUint(0n,1000).endCell()).storeRef(beginCell().storeUint(i+2,8).storeUint(0n,1000).endCell()).endCell();
  };
  for (let i = 0; i < 8; i++) {
    const r = await who.send({ to: item(s, h), value: GRAM('0.1'),
      body: itemSetRecordBody({ category: BigInt(9000 + i), record: big(i) }) });
    if (exitOf(r, item(s, h)) !== 0) console.log(`  record ${i} -> ${exitOf(r, item(s, h))}`);
  }
}

describe('probe6 · permissionless ops at the mainnet fee schedule', () => {
  it('ResyncOwner at its exact floor, repeated, on a maximum-state item', async () => {
    const s = await deployStack({ fund: '400' });
    legacyFees(s.bc);
    await wire(s);
    const alice = await s.bc.treasury('alice');
    const mallory = await s.bc.treasury('mallory');
    const h = await register(s, nextName(), 2, alice);
    await loadItem(s, alice, h);
    console.log('[R] records:', (await itemRecords(s, h)).count);
    // drain the item back down to its floor with one transfer to self
    await alice.send({ to: item(s, h), value: GRAM('0.5'),
      body: transferBody({ newOwner: alice.address, responseDestination: alice.address, forwardTonAmount: 0n }) });
    let b = await balOf(s, item(s, h));
    console.log('[R] item bal at floor:', b.toString());
    for (let i = 0; i < 40; i++) {
      const r2 = await mallory.send({ to: item(s, h), value: GRAM('0.21'), body: resyncOwnerBody(BigInt(i)) });
      if (i === 0 || i === 39) console.log(`  resync#${i} exit=${exitOf(r2, item(s, h))} bal=${await balOf(s, item(s, h))}`);
    }
    console.log('[R] after 40 resyncs:', (await balOf(s, item(s, h))).toString());
  });

  it('AskStaticData spam at a minimal value', async () => {
    const s = await deployStack({ fund: '300' });
    legacyFees(s.bc);
    await wire(s);
    const alice = await s.bc.treasury('alice');
    const mallory = await s.bc.treasury('mallory');
    const h = await register(s, nextName(), 2, alice);
    const b0 = await balOf(s, item(s, h));
    for (let i = 0; i < 30; i++)
      await mallory.send({ to: item(s, h), value: GRAM('0.01'), body: getStaticDataBody(BigInt(i)) });
    console.log(`[S] AskStaticData x30 @0.01: item bal ${b0} -> ${await balOf(s, item(s, h))}`);
  });

  it('minimum item balance a transfer can leave behind (mainnet fees)', async () => {
    const s = await deployStack({ fund: '900' });
    legacyFees(s.bc);
    await wire(s);
    const alice = await s.bc.treasury('alice');
    const bob = await s.bc.treasury('bob');
    for (const L of [1300, 1400, 1500, 1580, 1620, 1660, 1690]) {
      const h = await register(s, nextName(), 2, alice);
      const { root, cells } = wide(L);
      const b0 = await balOf(s, item(s, h));
      const r = await alice.send({ to: item(s, h), value: GRAM('0.21') + 1n,
        body: transferBody({ newOwner: bob.address, responseDestination: alice.address,
                             forwardTonAmount: 1n, forwardPayload: root }) });
      console.log(`[MIN cells=${String(cells).padStart(5)}] aborted=${aborted(r, item(s, h))} bal ${b0} -> ${await balOf(s, item(s, h))}`);
    }
  });
});
