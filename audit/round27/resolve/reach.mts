import { readFileSync } from 'node:fs';
import { normalizeEmojiName } from '../../../wrappers/normalization';
const t = JSON.parse(readFileSync('wrappers/emoji-table.json','utf8')) as any;
const unit = (h: string) => h.replace(/U\+/g,'').split('-').map((x:string)=>String.fromCodePoint(parseInt(x,16))).join('');
const units: string[] = [];
for (const c of [...t.codepoints, ...t.sequences]) { const n = normalizeEmojiName(unit(c)); if (n.ok) units.push(n.canonical); }
const B = (s:string)=>Buffer.byteLength(s,'utf8');
const BANNED = new Set([33,37,42,44,46,48]);
// 1-unit
let n1=0, b1=0; for (const u of units){n1++; if(BANNED.has(B(u))) b1++;}
// 2-unit (all ordered pairs)
let n2=0, b2=0; for (const a of units) for (const c of units){n2++; if(BANNED.has(B(a)+B(c))) b2++;}
// 3-unit: sample 400x400x(all) is too big; use byte-length histogram convolution
const hist = new Map<number,number>(); for(const u of units) hist.set(B(u),(hist.get(B(u))??0)+1);
function conv(a:Map<number,number>,b:Map<number,number>){const o=new Map<number,number>();
  for(const [x,cx] of a) for(const [y,cy] of b){const s=x+y; if(s>110)continue; o.set(s,(o.get(s)??0)+cx*cy);} return o;}
let cur = hist; const rows:string[]=[];
for(let k=1;k<=7;k++){
  let total=0,banned=0; for(const [len,c] of cur){total+=c; if(BANNED.has(len))banned+=c;}
  rows.push(`  ${k}-emoji names: ${total.toExponential(3)} total, ${(100*banned/total).toFixed(2)}% land on a tonapi-banned byte length`);
  cur = conv(cur, hist);
}
console.log(`units ${units.length}`);
console.log(`  1-emoji: ${n1} total, ${b1} banned (${(100*b1/n1).toFixed(2)}%)`);
console.log(`  2-emoji: ${n2} total, ${b2} banned (${(100*b2/n2).toFixed(2)}%)`);
rows.forEach(r=>console.log(r));
