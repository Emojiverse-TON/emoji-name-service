import { beginCell, Address, loadMessageRelaxed, loadMessage } from '@ton/core';
const dest = new Address(0, Buffer.alloc(32, 0x42));
const c = beginCell()
  .storeUint(0b0101, 4).storeUint(0, 2).storeAddress(dest).storeCoins(2000000000n)
  .storeUint(0,1).storeCoins(0).storeCoins(0).storeUint(0,64).storeUint(0,32)
  .storeUint(0,1).storeUint(0,1).storeUint(0xcafebabe,32).endCell();
const m = loadMessageRelaxed(c.beginParse());
console.log('relaxed parse:', JSON.stringify({type:m.info.type, bounce:m.info.bounce, bounced:m.info.bounced, value:m.info.value.coins.toString()}));
