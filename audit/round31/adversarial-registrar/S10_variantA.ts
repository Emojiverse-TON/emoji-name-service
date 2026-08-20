// R31 S10 — variant (A): identical verdicts, measured; and the gas it saves.
import { readFileSync } from 'fs';
import { Cell } from '@ton/core';
import { deployRegistrar, SHIPPED, callCheckName, frozenUnits, hex } from './_h';
import { modelUnitsOf } from './_model';
import { normalizeEmojiName } from '../../../wrappers/normalization';
const VA = () => Cell.fromBase64(readFileSync('audit/round31/adversarial-registrar/_prepatch/registrar_variantA.boc.b64','utf-8'));
const CP = [0x1F680,0x1F319,0x2764,0xFE0F,0x200D,0x20E3,0x30,0x23,0x1F1FA,0x1F1F8,0x1F3F4,
            0xE0067,0xE0062,0xE0065,0xE006E,0xE007F,0x1F3FB,0x1F3FF,0x1F468,0x1F469,0x1F467,
            0xA9,0x1F3F3,0x1F308];
async function main() {
  const A = await deployRegistrar(SHIPPED());
  const V = await deployRegistrar(VA());
  const c = (n:number)=>String.fromCodePoint(n);
  const inputs: string[] = [];
  for (const a of CP) inputs.push(c(a));
  for (const a of CP) for (const b of CP) inputs.push(c(a)+c(b));
  for (const a of CP) for (const b of CP) for (const d of CP) inputs.push(c(a)+c(b)+c(d));
  const uniq=[...new Set(inputs)];
  console.log('exhaustive length 1..3 over 24 codepoints:', uniq.length, 'strings');
  let diff=0;
  for (const s of uniq) {
    const k = Math.max(1, modelUnitsOf(s));
    const a = await callCheckName(A, s, k);
    const v = await callCheckName(V, s, k);
    if (a.exit !== v.exit) { diff++; if (diff<=10) console.log('DIFF', hex(s), 'shipped', a.exit, 'variantA', v.exit); }
  }
  console.log('verdict differences shipped vs variantA:', diff);
  // frozen table
  const canon = frozenUnits().map(s=>normalizeEmojiName(s)).filter(n=>n.ok).map(n=>n.canonical);
  let d2=0;
  for (const s of canon) { const a=await callCheckName(A,s,1), v=await callCheckName(V,s,1); if (a.exit!==v.exit) d2++; }
  console.log('frozen-table differences:', d2);
  console.log('\ngas:');
  const KISS='\u{1F469}\u{200D}\u{2764}\u{FE0F}\u{200D}\u{1F48B}\u{200D}\u{1F468}';
  for (const [label,s,k] of [['🚀',' \u{1F680}'.trim(),1],['🚀🌙','\u{1F680}\u{1F319}',2],
        ['7×🚀','\u{1F680}'.repeat(7),7],['4×👩‍❤️‍💋‍👨',KISS.repeat(4),4],
        ['👨‍👦‍👦×3+👨','\u{1F468}\u{200D}\u{1F466}\u{200D}\u{1F466}'.repeat(3)+'\u{1F468}',4]] as [string,string,number][]) {
    const a=await callCheckName(A,s,k), v=await callCheckName(V,s,k);
    console.log(`  ${label.padEnd(18)} shipped=${a.gas}  variantA=${v.gas}  saved=${Number(a.gas)-Number(v.gas)}` +
                (Number(v.gas)<=300000 && Number(a.gas)>300000 ? '   <-- back UNDER the 300k liteserver ceiling' : ''));
  }
}
main();
