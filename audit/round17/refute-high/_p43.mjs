import { Blockchain } from '@ton/sandbox';
import { Cell, Dictionary } from '@ton/core';
const bc = await Blockchain.create();
const root = Cell.fromBoc(Buffer.from(bc.config.toBoc()))[0];
const d = Dictionary.loadDirect(Dictionary.Keys.Int(32), Dictionary.Values.Cell(), root);
console.log('config params present:', [...d.keys()].sort((a,b)=>a-b).join(','));
const c43 = d.get(43);
if (!c43) { console.log('param 43 ABSENT -> node defaults apply'); }
else {
  const s = c43.beginParse();
  const tag = s.loadUint(8);
  console.log('param 43 tag = 0x' + tag.toString(16));
  const o = { max_msg_bits: s.loadUint(32), max_msg_cells: s.loadUint(32), max_library_cells: s.loadUint(32),
              max_vm_data_depth: s.loadUint(16), max_ext_msg_size: s.loadUint(32), max_ext_msg_depth: s.loadUint(16) };
  if (tag === 2) { o.max_acc_state_cells = s.loadUint(32); o.max_acc_state_bits = s.loadUint(32);
                   if (s.remainingBits >= 32) o.max_acc_public_libraries = s.loadUint(32);
                   if (s.remainingBits >= 32) o.defer_out_queue_size_limit = s.loadUint(32); }
  console.log(JSON.stringify(o, null, 2));
}
