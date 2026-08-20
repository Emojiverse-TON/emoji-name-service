// R17 / Tolk angle. Opcode + error-code hygiene across all contracts.
import { readFileSync } from 'fs';

const FILES = ['emoji_registrar_v4','emoji_resolver_v2','emoji_nft_collection','emoji_nft_item','dns_parent','dns_probe','mock_registrar'];

// ---- 1. error constants ----
console.log('## error constants: duplicate NUMBER within one contract (two names, one code)');
const allErr = new Map(); // file -> Map(num -> [names])
for (const f of FILES) {
  const src = readFileSync(`contracts/${f}.tolk`, 'utf8');
  const m = new Map();
  for (const mm of src.matchAll(/^const\s+(ERR_\w+)(?:\s*:\s*int)?\s*=\s*(\d+)\s*;/gm)) {
    const n = Number(mm[2]);
    if (!m.has(n)) m.set(n, []);
    m.get(n).push(mm[1]);
  }
  allErr.set(f, m);
  for (const [n, names] of [...m].sort((a,b)=>a[0]-b[0])) {
    if (names.length > 1) console.log(`  ${f}: ${n} = ${names.join(' AND ')}`);
  }
}
console.log('  (blank above = no intra-contract duplicates)');

console.log('\n## error constants: same NUMBER, different NAME, across contracts');
const byNum = new Map();
for (const [f, m] of allErr) for (const [n, names] of m) {
  if (!byNum.has(n)) byNum.set(n, []);
  for (const nm of names) byNum.get(n).push(`${f}:${nm}`);
}
for (const [n, list] of [...byNum].sort((a,b)=>a[0]-b[0])) {
  const distinct = new Set(list.map(x => x.split(':')[1]));
  if (distinct.size > 1) console.log(`  ${n}  ${list.join('  |  ')}`);
}

console.log('\n## reserved / illegal codes actually thrown or declared');
const RESERVED = { 0:'TVM success', 1:'TVM alt success', 2:'stack underflow', 3:'stack overflow', 4:'int overflow / div-by-zero', 5:'range check', 6:'invalid opcode', 7:'type check', 8:'cell overflow', 9:'cell underflow', 10:'dict error', 11:'unknown error (get-method / SENDMSG)', 13:'out of gas', 32:'action list invalid', 34:'action failed', 37:'not enough TON', 38:'not enough extra' };
for (const f of FILES) {
  const src = readFileSync(`contracts/${f}.tolk`, 'utf8');
  const nums = new Set();
  for (const mm of src.matchAll(/^const\s+(ERR_\w+)(?:\s*:\s*int)?\s*=\s*(\d+)\s*;/gm)) nums.add(Number(mm[2]));
  // literal throws
  for (const mm of src.matchAll(/\bthrow\s+(0x[0-9a-fA-F]+|\d+)\b/g)) nums.add(Number(mm[1]));
  const bad = [...nums].filter(n => RESERVED[n] !== undefined).sort((a,b)=>a-b);
  console.log(`  ${f.padEnd(24)} declared/thrown codes colliding with TVM reserved: ${bad.length? bad.map(n=>`${n} (${RESERVED[n]})`).join(', ') : 'none'}`);
}
console.log('  NOTE Tolk emits `0 THROWIF` itself for the default bounced-message guard; that is the');
console.log('       compiler\'s "return successfully" idiom, not a user throw. Only USER throws are listed.');

// ---- 2. opcodes ----
console.log('\n## opcodes: full table');
const ops = [];
for (const f of FILES) {
  const src = readFileSync(`contracts/${f}.tolk`, 'utf8');
  for (const mm of src.matchAll(/struct\s*\((0x[0-9a-fA-F]+)\)\s*(\w+)/g)) {
    ops.push({ file: f, op: mm[1].toLowerCase(), name: mm[2] });
  }
}
const byOp = new Map();
for (const o of ops) { if (!byOp.has(o.op)) byOp.set(o.op, []); byOp.get(o.op).push(o); }

console.log('\n### collisions WITHIN one contract (would make the union ambiguous)');
let intra = 0;
for (const [op, list] of byOp) {
  const perFile = new Map();
  for (const o of list) { if (!perFile.has(o.file)) perFile.set(o.file, []); perFile.get(o.file).push(o.name); }
  for (const [f, names] of perFile) if (names.length > 1) { console.log(`  ${op}  ${f}: ${names.join(', ')}`); intra++; }
}
if (!intra) console.log('  none');

console.log('\n### same opcode reused across contracts (intended cross-contract protocol, or accident?)');
for (const [op, list] of [...byOp].sort()) {
  if (new Set(list.map(o=>o.file)).size > 1) {
    console.log(`  ${op}  ${list.map(o=>`${o.file}/${o.name}`).join('  |  ')}`);
  }
}

// ---- 3. TEP standard opcodes ----
const TEP = {
  '0x00000000':'text comment / simple transfer (TEP-74 convention)',
  '0x5fcc3d14':'TEP-62 nft transfer',
  '0x05138d91':'TEP-62 ownership_assigned',
  '0xd53276db':'TEP-62/74 excesses',
  '0x2fcb26a2':'TEP-62 get_static_data',
  '0x8b771735':'TEP-62 report_static_data',
  '0x693d3950':'TEP-66 get_royalty_params',
  '0xa8cb00ad':'TEP-66 report_royalty_params',
  '0x0f8a7ea5':'TEP-74 jetton transfer',
  '0x7362d09c':'TEP-74 transfer_notification',
  '0x595f07bc':'TEP-74 burn',
  '0x178d4519':'TEP-74 internal_transfer',
  '0x7bdd97de':'TEP-74 burn_notification',
  '0x2fcb26a2_':'',
  '0x4eb1f0f9':'TEP-81 dnsresolve (getter, not an op)',
  '0xffffffff':'convention: unknown op sentinel',
};
console.log('\n### match against TEP-62 / 66 / 74 standard opcodes');
for (const [op, list] of [...byOp].sort()) {
  const std = TEP[op];
  console.log(`  ${op}  ${std ? 'STANDARD: ' + std : 'project-specific'}   <- ${list.map(o=>`${o.file}/${o.name}`).join(', ')}`);
}
console.log('\n### standard opcodes the project does NOT define (silently unhandled)');
for (const [op, desc] of Object.entries(TEP)) {
  if (op.endsWith('_')) continue;
  if (!byOp.has(op)) console.log(`  ${op}  ${desc}`);
}
