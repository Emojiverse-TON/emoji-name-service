// R31 S5c — the UNQUALIFIED spellings: how many of the 2,055 names does the
// chain accept with their VS-16s STRIPPED? Unicode's emoji-test.txt calls these
// the "minimally-qualified" / "unqualified" forms and vendors render them
// identically to the fully-qualified name; the normalizer canonicalises them
// BACK to the fully-qualified form, so the bytes the user sees blessed by
// `checkName` are not the bytes the signer will attest.
import { deployRegistrar, SHIPPED, callCheckName, frozenUnits, hex } from './_h';
import { modelCheckName } from './_model';
import { normalizeEmojiName } from '../../../wrappers/normalization';
const FE0F = /️/gu;
async function main() {
  const canon = frozenUnits().map(s => { const n = normalizeEmojiName(s); return n.ok ? n.canonical : null; })
                             .filter((x): x is string => x !== null);
  const withVs = canon.filter(u => u.includes('️'));
  console.log(`canonical units: ${canon.length}, of which carry at least one VS-16: ${withVs.length}`);
  let accepted = 0; const sample: string[] = [];
  for (const u of withVs) {
    const bare = u.replace(FE0F, '');
    if (!bare) continue;
    if (modelCheckName(bare, 1) === 0) { accepted++; if (sample.length < 12) sample.push(u); }
  }
  console.log(`UNQUALIFIED forms the chain accepts at the same unit count: ${accepted} of ${withVs.length}`);
  const R = await deployRegistrar(SHIPPED());
  let ok = 0, mm = 0;
  for (const u of sample) {
    const bare = u.replace(FE0F, '');
    const a = await callCheckName(R, bare, 1);
    const n = normalizeEmojiName(bare);
    if (a.exit === 0) ok++;
    if (a.exit !== modelCheckName(bare, 1)) mm++;
    console.log(`  [${hex(u).padEnd(34)}] -> unqualified [${hex(bare).padEnd(30)}] chain=${a.exit} ` +
                `normalizer canon=${n.ok ? hex(n.canonical) : n.reason}`);
  }
  console.log(`on-chain confirmation of ${sample.length}: accepted=${ok}, model mismatches=${mm}`);
}
main();
