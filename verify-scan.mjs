// Faithful mirror of checkCanonicalName's rolling window, tested against the
// full policy so a false positive/negative cannot reach the chain unnoticed.
//
// V7-27b: this file used to hardcode its own copy of the byte ranges, and that
// copy DRIFTED — when the moon block was repartitioned in the contract, this
// verifier still enforced the old ranges and reported the contract as having one
// MISS and two FALSE POSITIVES. A verifier that can disagree with the thing it
// verifies is worse than no verifier, because a green run is trusted.
//
// The ranges are now PARSED OUT OF THE CONTRACT, so the two cannot diverge: if
// checkCanonicalName changes and this file does not, the parse changes with it.
//
// R14B1-5: the scan MOVED, and the parse moved with it — which is the property
// this file claims one line above. `Reveal` must be able to REFUND a name the
// on-chain floor rejects (a bounce-stripped buyer lost 30.10 of 30.10 GRAM on a
// name the signer had signed), so the walk now lives in `checkCanonicalName`,
// which RETURNS the code, and `assertCanonicalName` is a two-line re-throwing
// shim for the admin paths and the `checkName` getter. Parsing the shim yields
// zero clauses and trips the FATAL guard below — that guard is exactly why this
// rename could not go unnoticed.
import { readFileSync } from 'fs';

const TOLK = readFileSync('contracts/emoji_registrar_v4.tolk', 'utf8');
const BODY = TOLK.slice(TOLK.indexOf('fun checkCanonicalName'),
                        TOLK.indexOf('fun assertAvailableForIssue'));

/**
 * Lift EVERY `if (<cond>) { throw ERR_CONFUSABLE_VARIANT; }` out of the contract,
 * with balanced-paren matching so nested conditions survive. The conditions are
 * plain integer comparisons on b1/b2/b3/b in both Tolk and JS, so they evaluate
 * directly — no transliteration, no second copy of the rule to drift.
 */
function liftClauses(src) {
  const out = [];
  let i = 0;
  while (true) {
    const t = src.indexOf('ERR_CONFUSABLE_VARIANT', i);
    if (t === -1) break;
    i = t + 1;
    const head = src.lastIndexOf('if (', t);
    if (head === -1) continue;
    // walk forward from the opening paren, tracking depth
    let d = 0, j = head + 3, endIdx = -1;
    for (; j < t; j++) {
      if (src[j] === '(') d++;
      else if (src[j] === ')') { d--; if (d === 0) { endIdx = j; break; } }
    }
    if (endIdx === -1) continue;
    out.push(src.slice(head + 4, endIdx));
  }
  return out;
}

const CLAUSES = liftClauses(BODY);
if (CLAUSES.length === 0) { console.error('FATAL: could not parse the byte scan out of the contract'); process.exit(1); }
const TEST = CLAUSES.map((c) => new Function('b1', 'b2', 'b3', 'b', 'return (' + c + ');'));

function scan(name) {
  const s = Buffer.from(name, 'utf8');
  let b1=0,b2=0,b3=0;
  for (const b of s) {
    if (b1===0xF0 && b2===0x9F && b3===0x8F && b>=0xBB && b<=0xBF) return 'SKIN_TONE(440)';
    // the 4-byte clauses sit inside `if (b1 == 0xF0 && b2 == 0x9F)`, which the
    // lift does not capture, so re-apply that guard to exactly those clauses;
    // the 3-byte 0xE2 clause carries its own b2 test and is unguarded.
    for (let k = 0; k < TEST.length; k++) {
      const fourByte = CLAUSES[k].includes('b3 ==') && !CLAUSES[k].includes('b2 ==');
      if (fourByte && !(b1 === 0xF0 && b2 === 0x9F)) continue;
      if (TEST[k](b1, b2, b3, b)) return 'CONFUSABLE(450)';
    }
    b1=b2; b2=b3; b3=b;
  }
  return 'OK';
}

const t = readFileSync('wrappers/normalization.ts','utf8');
const gsrc = t.match(/export const BLOCKED_GROUPS[\s\S]*?\n\];/)[0];
const groups=[...gsrc.matchAll(/keep: '([^']+)'[\s\S]*?block: \[([^\]]*)\]/g)]
  .map(m=>({keep:m[1],block:m[2].split(',').map(x=>x.trim().replace(/'/g,'')).filter(Boolean)}));

let fail=0;
console.log('1. every BLOCKED variant must be rejected');
for (const g of groups) for (const v of g.block) {
  const r=scan(v+v);
  if (r!=='CONFUSABLE(450)') { console.log('   MISS', v, r); fail++; }
}
console.log(`   ${groups.reduce((a,g)=>a+g.block.length,0)} variants checked -> ${fail?fail+' MISSED':'all rejected'}`);

console.log('2. every SURVIVOR must be allowed');
let f2=0;
for (const g of groups) { const r=scan(g.keep+g.keep); if (r!=='OK'){console.log('   FALSE POSITIVE',g.keep,r);f2++;} }
console.log(`   ${groups.length} survivors checked -> ${f2?f2+' WRONGLY BLOCKED':'all allowed'}`);

console.log('3. near-miss neighbours (one codepoint apart)');
for (const [a,b] of [['😮','😯'],['🕐','🕑'],['🌒','🌘'],['🌓','🌗'],['🌔','🌖'],['💙','🩵'],['🖤','🩶'],['❤','♥'],['✔','🗸'],['😕','🙁']])
  console.log(`   ${a} -> ${scan(a+a).padEnd(16)} ${b} -> ${scan(b+b)}`);

console.log('4. ordinary names must be untouched');
let f4=0;
// NOTE: 😀/😃/😄 moved into the BLOCKED confusable set in R8-4 (survivor 😆), so
// they are correctly rejected now. Replaced here with the survivor 😆😆 and 🥳🥳
// so this "ordinary names" sample only contains genuinely-registrable names.
for (const n of ['🚀🌙','❤️❤️❤️','👨‍👩‍👧','🇮🇹🇮🇹','👍👍','🔥🐍💎','🎨🎭','👩‍💻👩‍💻','⭐⭐','🌟🌟','😆😆','🥳🥳','🥰🥰','🤝🤝'])
  { const r=scan(n); if(r!=='OK'){console.log('   FALSE POSITIVE',n,r);f4++;} }
console.log(`   14 ordinary names -> ${f4?f4+' WRONGLY BLOCKED':'all allowed'}`);

console.log('5. skin tones still caught, incl. inside ZWJ');
for (const n of ['👍🏽','👨🏽‍💻','👩🏻‍🤝‍👨🏿']) console.log('   '+n.padEnd(8), scan(n));
console.log('6. a blocked variant hidden inside a ZWJ sequence');
console.log('   👨‍❤️‍👨 (real heart) ->', scan('👨‍❤️‍👨'));
console.log('   ☹ inside a pair     ->', scan('🚀☹'));
process.exit(fail+f2+f4 ? 1 : 0);
