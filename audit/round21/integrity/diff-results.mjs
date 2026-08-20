// R21 · REGRESSION-INTEGRITY — compare a mutant run against the pristine baseline.
//
// Attribution matters more than the red/green bit. A test that goes red because
// the mutant did not COMPILE, or because a fixture broke, is not a pin doing its
// job — so this differ reports, per test file:
//
//   newly-red   tests green on pristine, red on the mutant  <- the pin working
//   newly-green tests red on pristine, green on the mutant  <- suspicious
//   suite-error the file failed to COLLECT (not a pin, a break)
//
//   node diff-results.mjs <mutation-id> [tag ...]
import { readFileSync, existsSync } from 'fs';

const OUT = '/tmp/r21int/out';
const id = process.argv[2];
const tags = process.argv.slice(3);

// The tests/ baseline is SHARDED (plain, plain2, plain3): the first pass only
// covered the files the first mutation set named, and the widened re-runs pulled
// in more. All shards are merged under the 'plain' tag, otherwise a widened
// re-run silently compares against nothing and reports a false "held".
function load(label, tag) {
  const files = tag === 'plain'
    ? ['plain', 'plain2', 'plain3'].map(t => `${OUT}/${label}.${t}.json`)
    : [`${OUT}/${label}.${tag}.json`];
  const m = new Map();
  let total = 0, passed = 0, found = false;
  for (const p of files) {
    if (!existsSync(p)) continue;
    let j;
    try { j = JSON.parse(readFileSync(p, 'utf8')); } catch { continue; }
    found = true;
    total += j.numTotalTests ?? 0; passed += j.numPassedTests ?? 0;
    for (const s of j.testResults ?? [])
      for (const a of s.assertionResults ?? [])
        m.set(`${s.name.replace(/^.*\/(tests|audit)\//, '$1/')} :: ${a.fullName}`, a.status);
  }
  return found ? { map: m, raw: { numTotalTests: total, numPassedTests: passed } } : null;
}

let anyRed = 0, anyGreen = 0;
for (const tag of tags) {
  const base = load('baseline', tag);
  const mut = load(id, tag);
  if (!base) { console.log(`[${tag}] NO BASELINE — cannot attribute`); continue; }
  if (!mut) { console.log(`[${tag}] NO MUTANT RESULT (file did not run / crashed)`); continue; }
  const red = [], green = [];
  for (const [k, v] of base.map) {
    const w = mut.map.get(k);
    if (w === undefined) continue;
    if (v === 'passed' && w === 'failed') red.push(k);
    if (v === 'failed' && w === 'passed') green.push(k);
  }
  const missing = [...base.map.keys()].filter(k => !mut.map.has(k));
  anyRed += red.length; anyGreen += green.length;
  console.log(`[${tag}] baseline ${base.raw.numPassedTests}/${base.raw.numTotalTests} passed`
    + `  mutant ${mut.raw.numPassedTests}/${mut.raw.numTotalTests} passed`
    + `  -> ${red.length} NEWLY RED, ${green.length} newly green, ${missing.length} not run on mutant`);
  for (const k of red.slice(0, 12)) console.log(`    RED  ${k}`);
  if (red.length > 12) console.log(`    ... +${red.length - 12} more`);
  for (const k of green.slice(0, 6)) console.log(`    GRN  ${k}`);
  for (const k of missing.slice(0, 6)) console.log(`    GONE ${k}`);
}
console.log(`\nTOTAL newly-red ${anyRed}   newly-green ${anyGreen}`);
console.log(anyRed > 0 ? 'VERDICT: at least one pin went red' : 'VERDICT: **NOTHING WENT RED** — finding');
