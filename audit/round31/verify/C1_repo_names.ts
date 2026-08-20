// Every emoji run that appears in scripts/, docs/, integration/, wrappers/ and the
// published JSON artifacts, run through checkName on the PRE-R31 build and on the
// shipped one. Anything the round newly refuses is a documented example, a launch
// step or a published vector that stopped working.
import { readFileSync } from 'fs';
import { reg, callCheckName, cps } from './_v';
import { normalizeEmojiName } from '../../../wrappers/normalization';

const items: {n:string,f:string}[] = JSON.parse(readFileSync('/tmp/repo_names.json','utf8'));
(async () => {
  const base = await reg('base'), narrow = await reg('narrow');
  let newlyRefused = 0, sameVerdict = 0, newlyAccepted = 0;
  const rows: string[] = [];
  for (const {n, f} of items) {
    const units = [...n].length; // upper bound; try a range of counts and take the best exit
    let bB = 999, bN = 999;
    for (let k = 1; k <= Math.min(7, units); k++) {
      const b = await callCheckName(base, n, k); if (b.exit === 0) { bB = 0; break; } bB = Math.min(bB, b.exit);
    }
    for (let k = 1; k <= Math.min(7, units); k++) {
      const a = await callCheckName(narrow, n, k); if (a.exit === 0) { bN = 0; break; } bN = Math.min(bN, a.exit);
    }
    if (bB === 0 && bN !== 0) { newlyRefused++; const nz = normalizeEmojiName(n);
      rows.push(`NEWLY REFUSED  ${f}  [${cps(n)}]  base=0 narrow=${bN}  normalizer=${nz.ok?'ok':nz.reason}`); }
    else if (bB !== 0 && bN === 0) { newlyAccepted++; rows.push(`newly accepted ${f} [${cps(n)}]`); }
    else sameVerdict++;
  }
  console.log(`repo emoji runs checked: ${items.length}`);
  console.log(`  same verdict on both builds: ${sameVerdict}`);
  console.log(`  NEWLY REFUSED by R31:        ${newlyRefused}`);
  console.log(`  newly accepted:              ${newlyAccepted}`);
  for (const r of rows.slice(0, 40)) console.log('   ', r);
})();
