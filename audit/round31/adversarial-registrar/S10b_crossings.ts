import { readFileSync } from 'fs';
import { Cell } from '@ton/core';
import { deployRegistrar, SHIPPED, PREPATCH, callCheckName, hex } from './_h';
const VA = () => Cell.fromBase64(readFileSync('audit/round31/adversarial-registrar/_prepatch/registrar_variantA.boc.b64','utf-8'));
async function main() {
  const j = JSON.parse(readFileSync('audit/round31/adversarial-registrar/_out_S6b.json','utf8'));
  const A = await deployRegistrar(SHIPPED());
  const P = await deployRegistrar(PREPATCH());
  const V = await deployRegistrar(VA());
  let stillOver = 0;
  for (const c of j.crossed) {
    const s = c.hex.split(' ').map((h: string) => String.fromCodePoint(parseInt(h,16))).join('');
    const a = await callCheckName(A, s, c.units);
    const p = await callCheckName(P, s, c.units);
    const v = await callCheckName(V, s, c.units);
    if (Number(v.gas) > 300000) stillOver++;
    console.log(`${c.bytes}B/${c.units}u  pre=${p.gas} shipped=${a.gas} variantA=${v.gas}` +
                `  ${Number(v.gas) > 300000 ? 'STILL OVER 300k' : 'back under 300k'}   [${hex(s).slice(0,70)}]`);
  }
  console.log(`\n${j.crossed.length} names crossed the ceiling under the shipped patch; ` +
              `${stillOver} would still cross under variant A`);
}
main();
