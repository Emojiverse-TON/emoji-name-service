// Is the DIFFERENTIAL CLASS dead for the PRE-ROUND build too? If base, eager and
// narrow all agree on every input where the two dropped clauses could ever fire,
// then those two clauses were dead code in the strongest sense: they changed
// nothing that the walk did not already refuse for another reason, at the same
// or an earlier statement.
import { reg, callCheckName, cps } from './_v';
const ZWJ = 0x200d;
const DROPPED: number[] = [];
for (let c = 0xe0020; c <= 0xe007f; c++) DROPPED.push(c);
for (let c = 0x1f3fb; c <= 0x1f3ff; c++) DROPPED.push(c);
const PRE: number[][] = [[ZWJ],[0x1f680,ZWJ],[0x30,ZWJ],[0x30,0xfe0f,0x20e3,ZWJ],[0x1f1fa,ZWJ],
  [0x1f1fa,0x1f1f8,ZWJ],[0x1f3f4,ZWJ],[0x1f3f4,0xe0067,0xe0062,0xe0073,0xe0063,0xe0074,0xe007f,ZWJ],
  [0x2764,0xfe0f,ZWJ],[0x1f680,0x1f319,ZWJ],[0x1f680,ZWJ,ZWJ],[0x1f468,ZWJ,0x1f469,ZWJ]];
const SUF: number[][] = [[],[0x1f680],[ZWJ,0x1f680]];
(async () => {
  const base = await reg('base'), eager = await reg('eager'), narrow = await reg('narrow');
  let n = 0, diff = 0; const eg: string[] = []; const h: Record<string,number> = {};
  for (const p of PRE) for (const c of DROPPED) for (const s of SUF) {
    const str = [...p, c, ...s].map(x => String.fromCodePoint(x)).join('');
    const b = await callCheckName(base, str, 1), e = await callCheckName(eager, str, 1),
          w = await callCheckName(narrow, str, 1);
    n++; h[`${b.exit}`] = (h[`${b.exit}`] ?? 0) + 1;
    if (b.exit !== e.exit || b.exit !== w.exit) { diff++; if (eg.length < 10) eg.push(`${cps(str)} base=${b.exit} eager=${e.exit} narrow=${w.exit}`); }
  }
  console.log(`differential-class inputs: ${n}`);
  console.log(`base vs eager-wide vs narrow DIVERGENCES: ${diff}`);
  console.log('base verdict histogram:', Object.entries(h).map(([k,v])=>`${k}:${v}`).join('  '));
  for (const x of eg) console.log('  ', x);
})();
