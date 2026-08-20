import { readFileSync } from 'node:fs';
import { normalizeEmojiName } from '../../../wrappers/normalization';
const t = JSON.parse(readFileSync('wrappers/emoji-table.json','utf8')) as any;
const cps: string[] = t.codepoints; const seqs: string[] = t.sequences;
const unit = (h: string) => h.replace(/U\+/g,"").split("-").map(x=>String.fromCodePoint(parseInt(x,16))).join("");
const units = new Set<string>();
for (const c of [...cps, ...seqs]) units.add(unit(c));
// canonical byte length of each single unit
const lens = new Map<number, string>();
for (const u of units) {
  const n = normalizeEmojiName(u);
  if (!n.ok) continue;
  const b = Buffer.byteLength(n.canonical, 'utf8');
  if (!lens.has(b)) lens.set(b, n.canonical);
}
const sizes = [...lens.keys()].sort((a,b)=>a-b);
console.log('units:', units.size, 'distinct canonical byte sizes of ONE emoji:', sizes.join(','));
// achievable label byte totals with k<=7 units
const reach = new Map<number, number[]>();   // bytes -> composition
let cur = new Map<number, number[]>([[0, []]]);
for (let k = 1; k <= 7; k++) {
  const nxt = new Map<number, number[]>();
  for (const [b, comp] of cur) for (const s of sizes) {
    const nb = b + s; if (nb > 110) continue;
    if (!nxt.has(nb)) nxt.set(nb, [...comp, s]);
  }
  for (const [b, comp] of nxt) if (!reach.has(b)) reach.set(b, comp);
  cur = nxt;
}
for (const target of [33, 37, 42, 44, 46, 48]) {
  const c = reach.get(target);
  console.log(`  label ${target}B  reachable=${!!c}  ${c ? 'e.g. ' + c.join('+') + ` (${c.length} emoji)` : ''}`);
}
// build a concrete 33-byte name
function build(comp: number[]): string {
  let out = ''; for (const s of comp) out += lens.get(s)!; return out;
}
for (const target of [33, 37, 42, 44, 46, 48]) {
  const c = reach.get(target); if (!c) continue;
  const name = build(c);
  const n = normalizeEmojiName(name);
  console.log(`  ${target}B -> "${name}"  ok=${n.ok} units=${n.emojiCount} bytes=${Buffer.byteLength(n.canonical,'utf8')}`
    + `  canonical=${Buffer.byteLength(n.canonical + '.emojiverse.ton','utf8')}B`
    + `  alias=${Buffer.byteLength(n.canonical + '.emoji','utf8')}B`
    + `  emj=${Buffer.byteLength(n.canonical + '.emj','utf8')}B`);
}
