// Where do the "2 cells per name" actually go? This decides whether moving
// records into the NFT item raises the cap, or just moves the bottleneck.
import { Dictionary, beginCell, Cell } from '@ton/core';
import { createHash } from 'crypto';

function countCells(root: Cell): number {
  const seen = new Set<string>();
  const stack = [root];
  while (stack.length) {
    const c = stack.pop()!;
    const h = c.hash().toString('hex');
    if (seen.has(h)) continue;
    seen.add(h);
    for (const r of c.refs) stack.push(r);
  }
  return seen.size;
}

function measure(n: number, valueBits: number, label: string) {
  const d = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell());
  for (let i = 0; i < n; i++) {
    // pseudo-random 256-bit keys, like sha256 name hashes
    const k = BigInt('0x' + createHash('sha256')
      .update('name' + i).digest('hex'));
    const b = beginCell();
    for (let j = 0; j < Math.floor(valueBits / 32); j++) b.storeUint(0xdeadbeef, 32);
    d.set(k, b.endCell());
  }
  const cell = beginCell().storeDictDirect(d).endCell();
  const cells = countCells(cell);
  console.log(`  ${label.padEnd(38)} n=${String(n).padStart(5)}  cells=${String(cells).padStart(6)}  per-entry=${(cells / n).toFixed(3)}`);
  return cells / n;
}

console.log('\nDICT OVERHEAD — a TON hashmap with 256-bit keys is a Patricia trie.');
console.log('A trie with N leaves has N-1 internal branch nodes => ~2N-1 cells,');
console.log('IRRESPECTIVE of how small the value is. Verifying:\n');

// value stored as a REF (what Dictionary.Values.Cell does) — 1 extra cell each
measure(200, 32, 'value in a ref (32 bits)');
measure(400, 32, 'value in a ref (32 bits)');

console.log('\nNow the shape the registrar actually uses — value INLINE in the leaf.');
console.log('(Tolk stores a small struct inline; measured on-chain = 2.000/name.)\n');

function measureInline(n: number, valueBits: number, label: string) {
  const d = Dictionary.empty(Dictionary.Keys.BigUint(256),
    Dictionary.Values.BigUint(valueBits));
  for (let i = 0; i < n; i++) {
    const k = BigInt('0x' + createHash('sha256')
      .update('name' + i).digest('hex'));
    d.set(k, 123n);
  }
  const cell = beginCell().storeDictDirect(d).endCell();
  const cells = countCells(cell);
  console.log(`  ${label.padEnd(38)} n=${String(n).padStart(5)}  cells=${String(cells).padStart(6)}  per-entry=${(cells / n).toFixed(3)}`);
  return cells / n;
}
measureInline(200, 64, 'inline value, 64 bits');
measureInline(400, 64, 'inline value, 64 bits');
measureInline(400, 348, 'inline value, 348 bits (NameRecord)');
measureInline(400, 8, 'inline value, 8 bits (as small as it gets)');

console.log('\nCONCLUSION: per-entry cell cost is ~2 regardless of value size, because');
console.log('it is the TRIE STRUCTURE, not the payload. Shrinking NameRecord cannot');
console.log('help; only FEWER ENTRIES per contract can.\n');
